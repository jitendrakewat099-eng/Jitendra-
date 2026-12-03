import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Mic,
  MicOff,
  Phone,
  PhoneCall,
  Plus,
  Send,
  ShieldCheck,
  Smartphone,
  Square,
  Trash2,
  Upload,
  Users,
  Volume2,
  AlertCircle,
  X,
} from "lucide-react";
import {
  executeDeviceAction,
  hasNativeBridge,
  normalizePhoneNumber,
  parseVCardContacts,
  type ActionExecutionResult,
  type ContactEntry,
  type PendingCallConfirmation,
  type ToolName,
} from "./lib/actionBridge";
import { GeminiLiveAudioEngine } from "./lib/audioPipeline";

type SessionPhase = "idle" | "connecting" | "listening" | "speaking" | "error";
type ActiveSection = "assistant" | "actions" | "contacts" | "android";

interface TranscriptMessage {
  id: string;
  role: "user" | "arushi" | "action";
  text: string;
  timestamp: string;
  actionResult?: ActionExecutionResult;
  toolName?: string;
}

interface ActionLogEntry {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  result: ActionExecutionResult;
  timestamp: string;
}

const CONTACTS_STORAGE_KEY = "arushi_user_contacts_v1";
const CONFIRM_CALL_STORAGE_KEY = "arushi_confirm_call_v1";

function formatClockTime(): string {
  return new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function loadStoredContacts(): ContactEntry[] {
  try {
    const raw = localStorage.getItem(CONTACTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function App() {
  const [phase, setPhase] = useState<SessionPhase>("idle");
  const [isMuted, setIsMuted] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveSection>("assistant");

  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [actionLog, setActionLog] = useState<ActionLogEntry[]>([]);
  const [textDraft, setTextDraft] = useState("");

  const [contacts, setContacts] = useState<ContactEntry[]>(loadStoredContacts);
  const [newContactName, setNewContactName] = useState("");
  const [newContactPhone, setNewContactPhone] = useState("");
  const [newContactRelation, setNewContactRelation] = useState("");
  const [contactFeedback, setContactFeedback] = useState<string | null>(null);

  const [requireCallConfirmation, setRequireCallConfirmation] = useState<boolean>(
    () => {
      try {
        return localStorage.getItem(CONFIRM_CALL_STORAGE_KEY) !== "false";
      } catch {
        return true;
      }
    },
  );
  const [pendingCall, setPendingCall] = useState<PendingCallConfirmation | null>(
    null,
  );

  const nativeBridgeActive = useMemo(() => hasNativeBridge(), []);
  const supportsWebContactsApi = useMemo(
    () =>
      typeof navigator !== "undefined" &&
      "contacts" in navigator &&
      "ContactsManager" in window,
    [],
  );

  const wsRef = useRef<WebSocket | null>(null);
  const audioEngineRef = useRef<GeminiLiveAudioEngine | null>(null);
  const contactsRef = useRef<ContactEntry[]>(contacts);
  const requireConfirmRef = useRef<boolean>(requireCallConfirmation);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const vcfInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    contactsRef.current = contacts;
    try {
      localStorage.setItem(CONTACTS_STORAGE_KEY, JSON.stringify(contacts));
    } catch {
      // Ignore storage quota errors
    }
  }, [contacts]);

  useEffect(() => {
    requireConfirmRef.current = requireCallConfirmation;
    try {
      localStorage.setItem(
        CONFIRM_CALL_STORAGE_KEY,
        String(requireCallConfirmation),
      );
    } catch {
      // Ignore storage errors
    }
  }, [requireCallConfirmation]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const appendTranscriptDelta = useCallback(
    (role: "user" | "arushi", deltaText: string) => {
      if (!deltaText) return;
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.role === role) {
          const updated = [...prev];
          updated[updated.length - 1] = {
            ...last,
            text: last.text + deltaText,
          };
          return updated;
        }
        return [
          ...prev,
          {
            id: `${role}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            role,
            text: deltaText,
            timestamp: formatClockTime(),
          },
        ];
      });
    },
    [],
  );

  const requestCallConfirmation = useCallback(
    (displayName: string, phoneNumber: string) => {
      return new Promise<"call" | "dialer" | "cancel">((resolve) => {
        setPendingCall({
          id: `call_${Date.now()}`,
          displayName,
          phoneNumber,
          resolve,
        });
      });
    },
    [],
  );

  const resolvePendingCall = useCallback(
    (decision: "call" | "dialer" | "cancel") => {
      setPendingCall((current) => {
        if (current) {
          current.resolve(decision);
        }
        return null;
      });
    },
    [],
  );

  const stopSession = useCallback(() => {
    if (wsRef.current) {
      try {
        if (wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: "close" }));
        }
        wsRef.current.close();
      } catch {
        // Ignore close errors
      }
      wsRef.current = null;
    }

    if (audioEngineRef.current) {
      audioEngineRef.current.stop();
      audioEngineRef.current = null;
    }

    setMicLevel(0);
    setIsMuted(false);
    setPhase("idle");
  }, []);

  useEffect(() => {
    return () => {
      stopSession();
    };
  }, [stopSession]);

  const startSession = useCallback(async () => {
    if (phase === "connecting" || phase === "listening" || phase === "speaking") {
      return;
    }

    setErrorBanner(null);
    setPhase("connecting");

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/live`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    const engine = new GeminiLiveAudioEngine({
      onAudioChunk: (base64Pcm16k) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "audio", data: base64Pcm16k }));
        }
      },
      onMicLevel: (level) => {
        setMicLevel(level);
      },
      onSpeakingChange: (speaking) => {
        setPhase((current) => {
          if (current === "idle" || current === "error") return current;
          return speaking ? "speaking" : "listening";
        });
      },
    });
    audioEngineRef.current = engine;

    ws.onopen = async () => {
      try {
        await engine.start();
        setPhase("listening");
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : "Microphone permission is required for voice conversation.";
        setErrorBanner(msg);
        stopSession();
        setPhase("error");
      }
    };

    ws.onmessage = async (event) => {
      let msg: {
        type?: string;
        data?: string;
        text?: string;
        message?: string;
        calls?: Array<{
          id: string;
          name: string;
          args: Record<string, unknown>;
        }>;
      };
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === "ready") {
        setPhase((current) => (current === "connecting" ? "listening" : current));
      } else if (msg.type === "audio" && msg.data) {
        engine.enqueueOutputAudio(msg.data);
      } else if (msg.type === "interrupted") {
        engine.interrupt();
        setPhase("listening");
      } else if (msg.type === "input_transcript" && msg.text) {
        appendTranscriptDelta("user", msg.text);
      } else if (msg.type === "output_transcript" && msg.text) {
        appendTranscriptDelta("arushi", msg.text);
      } else if (msg.type === "tool_call" && Array.isArray(msg.calls)) {
        const responses = [];
        for (const call of msg.calls) {
          const result = await executeDeviceAction(
            call.name as ToolName,
            call.args || {},
            {
              contacts: contactsRef.current,
              requireCallConfirmation: requireConfirmRef.current,
              requestCallConfirmation,
            },
          );

          const entry: ActionLogEntry = {
            id: call.id,
            toolName: call.name,
            args: call.args || {},
            result,
            timestamp: formatClockTime(),
          };
          setActionLog((prev) => [entry, ...prev]);

          setMessages((prev) => [
            ...prev,
            {
              id: `action_${call.id}`,
              role: "action",
              toolName: call.name,
              text: result.message,
              timestamp: entry.timestamp,
              actionResult: result,
            },
          ]);

          responses.push({
            id: call.id,
            name: call.name,
            response: {
              executed: result.executed,
              status: result.status,
              mode: result.mode,
              message: result.message,
              phoneNumber: result.phoneNumber,
              contact: result.contact,
              matches: result.matches,
            },
          });
        }

        if (ws.readyState === WebSocket.OPEN && responses.length > 0) {
          ws.send(JSON.stringify({ type: "tool_response", responses }));
        }
      } else if (msg.type === "error") {
        setErrorBanner(
          msg.message || "Voice session error. Please try reconnecting.",
        );
        stopSession();
        setPhase("error");
      } else if (msg.type === "session_closed") {
        stopSession();
      }
    };

    ws.onerror = () => {
      setErrorBanner("Unable to reach the Arushi voice server.");
      stopSession();
      setPhase("error");
    };

    ws.onclose = () => {
      if (wsRef.current === ws) {
        audioEngineRef.current?.stop();
        audioEngineRef.current = null;
        wsRef.current = null;
        setPhase((prev) => (prev === "error" ? "error" : "idle"));
      }
    };
  }, [appendTranscriptDelta, phase, requestCallConfirmation, stopSession]);

  const toggleMute = useCallback(() => {
    setIsMuted((prev) => {
      const next = !prev;
      audioEngineRef.current?.setMuted(next);
      return next;
    });
  }, []);

  const handleSendText = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = textDraft.trim();
      if (!trimmed || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        return;
      }
      wsRef.current.send(JSON.stringify({ type: "text", text: trimmed }));
      setMessages((prev) => [
        ...prev,
        {
          id: `user_txt_${Date.now()}`,
          role: "user",
          text: trimmed,
          timestamp: formatClockTime(),
        },
      ]);
      setTextDraft("");
    },
    [textDraft],
  );

  const handleAddContact = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      setContactFeedback(null);
      const name = newContactName.trim();
      const normalizedPhone = normalizePhoneNumber(newContactPhone);
      if (!name) {
        setContactFeedback("Enter a contact name.");
        return;
      }
      if (!normalizedPhone) {
        setContactFeedback("Enter a valid phone number.");
        return;
      }

      const entry: ContactEntry = {
        id: `contact_${Date.now()}`,
        name,
        phoneNumber: normalizedPhone,
        relationship: newContactRelation.trim() || undefined,
      };
      setContacts((prev) => [...prev, entry]);
      setNewContactName("");
      setNewContactPhone("");
      setNewContactRelation("");
      setContactFeedback(`Saved ${name}.`);
    },
    [newContactName, newContactPhone, newContactRelation],
  );

  const handlePickDeviceContacts = useCallback(async () => {
    setContactFeedback(null);
    const nav = navigator as Navigator & {
      contacts?: {
        select: (
          props: string[],
          opts: { multiple: boolean },
        ) => Promise<Array<{ name?: string[]; tel?: string[] }>>;
      };
    };
    if (!nav.contacts?.select) {
      setContactFeedback(
        "Device Contact Picker is only supported on Chrome for Android.",
      );
      return;
    }
    try {
      const picked = await nav.contacts.select(["name", "tel"], {
        multiple: true,
      });
      const added: ContactEntry[] = [];
      picked.forEach((item, idx) => {
        const name = item.name?.[0]?.trim();
        const phone = item.tel?.[0] ? normalizePhoneNumber(item.tel[0]) : null;
        if (name && phone) {
          added.push({
            id: `picked_${Date.now()}_${idx}`,
            name,
            phoneNumber: phone,
          });
        }
      });
      if (added.length > 0) {
        setContacts((prev) => [...prev, ...added]);
        setContactFeedback(`Imported ${added.length} device contact(s).`);
      }
    } catch {
      setContactFeedback("Contact selection was cancelled.");
    }
  }, []);

  const handleImportVcf = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = typeof reader.result === "string" ? reader.result : "";
        const parsed = parseVCardContacts(text);
        if (parsed.length === 0) {
          setContactFeedback("No valid contacts found in that .vcf file.");
        } else {
          setContacts((prev) => [...prev, ...parsed]);
          setContactFeedback(`Imported ${parsed.length} contact(s) from vCard.`);
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    },
    [],
  );

  const isSessionActive =
    phase === "connecting" || phase === "listening" || phase === "speaking";

  const orbScale =
    phase === "speaking"
      ? 1.07
      : phase === "listening"
        ? 1 + micLevel * 0.14
        : 1;

  const phaseLabel =
    phase === "connecting"
      ? "Connecting to Arushi"
      : phase === "speaking"
        ? "Arushi is speaking"
        : phase === "listening"
          ? isMuted
            ? "Microphone muted"
            : "Listening in any language"
          : phase === "error"
            ? "Connection interrupted"
            : "Ready to talk";

  return (
    <div className="min-h-screen flex flex-col bg-[#F6F5F1] text-zinc-900">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-30 bg-[#F6F5F1]/90 backdrop-blur-md border-b border-zinc-200/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-12 md:h-14 flex items-center justify-between gap-8">
          <span className="font-display text-lg font-semibold tracking-tight text-zinc-900 whitespace-nowrap shrink-0">
            Arushi
          </span>

          <nav
            aria-label="Workspace navigation"
            className="hidden md:flex items-center gap-6 text-sm font-medium text-zinc-600"
          >
            <button
              type="button"
              onClick={() => setActiveTab("assistant")}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                activeTab === "assistant"
                  ? "text-zinc-900 border-teal-700"
                  : "border-transparent hover:text-zinc-900"
              }`}
            >
              Voice Assistant
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("actions")}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                activeTab === "actions"
                  ? "text-zinc-900 border-teal-700"
                  : "border-transparent hover:text-zinc-900"
              }`}
            >
              Action History
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("contacts")}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                activeTab === "contacts"
                  ? "text-zinc-900 border-teal-700"
                  : "border-transparent hover:text-zinc-900"
              }`}
            >
              Contacts
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("android")}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                activeTab === "android"
                  ? "text-zinc-900 border-teal-700"
                  : "border-transparent hover:text-zinc-900"
              }`}
            >
              Android Bridge
            </button>
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={isSessionActive ? stopSession : startSession}
              disabled={phase === "connecting"}
              className={`min-h-[40px] px-4 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap shrink-0 flex items-center gap-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 ${
                isSessionActive
                  ? "bg-zinc-900 text-white hover:bg-zinc-800"
                  : "bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-60"
              }`}
            >
              {phase === "connecting" ? (
                <>
                  <Mic className="w-4 h-4" />
                  <span>Connecting...</span>
                </>
              ) : isSessionActive ? (
                <>
                  <Square className="w-3.5 h-3.5 fill-current" />
                  <span>End Session</span>
                </>
              ) : (
                <>
                  <Mic className="w-4 h-4" />
                  <span>Start Voice</span>
                </>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 pb-24 md:pb-8 grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        {/* Left Column: Primary Voice Stage */}
        <section
          aria-label="Voice Control Stage"
          className={`lg:col-span-5 bg-white rounded-2xl border border-zinc-200/80 p-6 flex flex-col justify-between ${
            activeTab !== "assistant" ? "hidden lg:flex" : "flex"
          }`}
        >
          <div>
            <div className="flex items-center justify-between gap-4">
              <h1 className="font-display text-2xl font-semibold tracking-tight text-zinc-900">
                Arushi Voice
              </h1>
              <span className="text-xs font-medium text-zinc-500 whitespace-nowrap">
                {nativeBridgeActive ? "Android Native Bridge" : "Web Browser Mode"}
              </span>
            </div>
            <p className="mt-2 text-sm text-zinc-600 leading-relaxed max-w-md">
              Speak naturally in Hindi, English, Hinglish, or regional languages.
              Switch languages anytime or ask Arushi to open apps and place
              calls.
            </p>
          </div>

          {/* Interactive Voice Orb */}
          <div className="my-10 flex flex-col items-center justify-center">
            <button
              type="button"
              onClick={isSessionActive ? stopSession : startSession}
              aria-label={
                isSessionActive
                  ? "Stop voice conversation"
                  : "Start voice conversation"
              }
              className="group relative w-44 h-44 rounded-full flex items-center justify-center focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-teal-700"
            >
              <span
                aria-hidden="true"
                style={{ transform: `scale(${orbScale})` }}
                className={`absolute inset-0 rounded-full transition-transform duration-150 ${
                  phase === "speaking"
                    ? "bg-teal-600/15 ring-1 ring-teal-600/30"
                    : phase === "listening"
                      ? "bg-teal-700/10 ring-1 ring-teal-700/20"
                      : "bg-zinc-100 ring-1 ring-zinc-200"
                }`}
              />
              <span
                className={`relative z-10 w-28 h-28 rounded-full flex items-center justify-center shadow-sm transition-colors duration-200 ${
                  phase === "speaking"
                    ? "bg-teal-700 text-white"
                    : phase === "listening"
                      ? "bg-zinc-900 text-white"
                      : "bg-white text-zinc-900 border border-zinc-200 group-hover:border-teal-700"
                }`}
              >
                {phase === "speaking" ? (
                  <Volume2 className="w-9 h-9" />
                ) : isSessionActive ? (
                  <Mic className="w-9 h-9" />
                ) : (
                  <Mic className="w-9 h-9 text-teal-700" />
                )}
              </span>
            </button>

            <div className="mt-6 text-center">
              <p className="text-base font-medium text-zinc-900">{phaseLabel}</p>
              <p className="mt-1 text-xs text-zinc-500">
                Automatic language detection · Interrupt anytime while speaking
              </p>
            </div>

            {errorBanner && (
              <div
                role="alert"
                className="mt-5 w-full rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 flex items-start gap-2.5"
              >
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-rose-600" />
                <span>{errorBanner}</span>
              </div>
            )}
          </div>

          {/* Voice Controls & Safety Toggle */}
          <div className="space-y-4 pt-4 border-t border-zinc-100">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={toggleMute}
                disabled={!isSessionActive}
                className="flex-1 min-h-[44px] px-4 py-2 rounded-xl border border-zinc-200 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-45 disabled:cursor-not-allowed flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
              >
                {isMuted ? (
                  <>
                    <MicOff className="w-4 h-4 text-rose-600" />
                    <span>Unmute Mic</span>
                  </>
                ) : (
                  <>
                    <Mic className="w-4 h-4 text-zinc-700" />
                    <span>Mute Mic</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => audioEngineRef.current?.interrupt()}
                disabled={phase !== "speaking"}
                className="flex-1 min-h-[44px] px-4 py-2 rounded-xl border border-zinc-200 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-45 disabled:cursor-not-allowed flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
              >
                <Square className="w-3.5 h-3.5 text-zinc-700" />
                <span>Stop Audio</span>
              </button>
            </div>

            <label className="flex items-center justify-between gap-3 py-1 cursor-pointer">
              <span className="flex items-center gap-2 text-xs text-zinc-600">
                <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0" />
                <span>Confirm before placing phone calls</span>
              </span>
              <input
                type="checkbox"
                checked={requireCallConfirmation}
                onChange={(e) => setRequireCallConfirmation(e.target.checked)}
                className="h-4 w-4 accent-teal-700 rounded"
              />
            </label>
          </div>
        </section>

        {/* Right Column: Live Conversation, Actions, Contacts, and Bridge Spec */}
        <section className="lg:col-span-7 bg-white rounded-2xl border border-zinc-200/80 flex flex-col overflow-hidden min-h-[540px]">
          {/* Desktop Sub-Header */}
          <div className="px-6 py-4 border-b border-zinc-100 flex items-center justify-between gap-4">
            <h2 className="font-display text-base font-semibold text-zinc-900">
              {activeTab === "assistant" && "Live Conversation"}
              {activeTab === "actions" && "Executed Device Actions"}
              {activeTab === "contacts" && "Device Contacts"}
              {activeTab === "android" && "Android WebView Bridge"}
            </h2>
            <span className="text-xs text-zinc-500 tabular-nums whitespace-nowrap">
              {activeTab === "assistant" && `${messages.length} entries`}
              {activeTab === "actions" && `${actionLog.length} actions`}
              {activeTab === "contacts" && `${contacts.length} saved`}
              {activeTab === "android" &&
                (nativeBridgeActive ? "Bridge attached" : "Browser fallback")}
            </span>
          </div>

          {/* Tab 1: Live Conversation Transcript */}
          {activeTab === "assistant" && (
            <>
              <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4 max-h-[540px]">
                {messages.length === 0 ? (
                  <div className="h-full min-h-[320px] flex flex-col items-center justify-center text-center px-4">
                    <p className="font-display text-base font-medium text-zinc-800">
                      Start speaking with Arushi
                    </p>
                    <p className="mt-2 text-sm text-zinc-500 max-w-md leading-relaxed">
                      Try saying “Hello Arushi”, “Hindi mein baat karo”, “WhatsApp
                      kholo”, “Open YouTube”, “Mummy ko call karo”, or “Call
                      9876543210”.
                    </p>
                  </div>
                ) : (
                  messages.map((msg) => {
                    if (msg.role === "action") {
                      const succeeded = msg.actionResult?.executed;
                      return (
                        <div
                          key={msg.id}
                          className="rounded-xl border border-zinc-200 bg-zinc-50/70 px-4 py-3 text-sm"
                        >
                          <div className="flex items-center justify-between gap-3">
                            <span className="font-medium text-zinc-900 flex items-center gap-2">
                              {succeeded ? (
                                <CheckCircle2 className="w-4 h-4 text-teal-700 shrink-0" />
                              ) : (
                                <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                              )}
                              <span>{msg.toolName}</span>
                            </span>
                            <span className="text-xs text-zinc-500 tabular-nums">
                              {msg.actionResult?.mode} · {msg.timestamp}
                            </span>
                          </div>
                          <p className="mt-1.5 text-zinc-700 leading-relaxed">
                            {msg.text}
                          </p>
                          {msg.actionResult?.actionUrl && (
                            <a
                              href={msg.actionResult.actionUrl}
                              target={
                                msg.actionResult.actionUrl.startsWith("http")
                                  ? "_blank"
                                  : undefined
                              }
                              rel={
                                msg.actionResult.actionUrl.startsWith("http")
                                  ? "noopener noreferrer"
                                  : undefined
                              }
                              className="mt-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-teal-800 hover:text-teal-900 underline underline-offset-2"
                            >
                              <span>
                                {msg.actionResult.actionLabel || "Open Action"}
                              </span>
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          )}
                        </div>
                      );
                    }

                    const isUser = msg.role === "user";
                    return (
                      <div
                        key={msg.id}
                        className={`flex flex-col ${
                          isUser ? "items-end" : "items-start"
                        }`}
                      >
                        <div className="flex items-center gap-2 text-xs text-zinc-500 mb-1">
                          <span>{isUser ? "You" : "Arushi"}</span>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">{msg.timestamp}</span>
                        </div>
                        <div
                          className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
                            isUser
                              ? "bg-zinc-900 text-white"
                              : "bg-[#F6F5F1] text-zinc-900 border border-zinc-200/70"
                          }`}
                        >
                          {msg.text}
                        </div>
                      </div>
                    );
                  })
                )}
                <div ref={transcriptEndRef} />
              </div>

              {/* Optional Text Message Input during Active Voice Session */}
              <form
                onSubmit={handleSendText}
                className="p-4 border-t border-zinc-100 flex items-center gap-2"
              >
                <input
                  type="text"
                  value={textDraft}
                  onChange={(e) => setTextDraft(e.target.value)}
                  disabled={!isSessionActive}
                  placeholder={
                    isSessionActive
                      ? "Type a message or command to Arushi..."
                      : "Start voice session to talk or send commands"
                  }
                  className="flex-1 min-h-[44px] px-3.5 py-2 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-teal-700 disabled:bg-zinc-50"
                />
                <button
                  type="submit"
                  disabled={!isSessionActive || !textDraft.trim()}
                  aria-label="Send message"
                  className="min-h-[44px] min-w-[44px] px-4 rounded-xl bg-teal-700 text-white hover:bg-teal-800 disabled:opacity-45 disabled:cursor-not-allowed flex items-center justify-center transition-colors"
                >
                  <Send className="w-4 h-4" />
                </button>
              </form>
            </>
          )}

          {/* Tab 2: Executed Device Actions Log */}
          {activeTab === "actions" && (
            <div className="flex-1 overflow-y-auto p-6 space-y-3">
              {actionLog.length === 0 ? (
                <div className="min-h-[320px] flex flex-col items-center justify-center text-center">
                  <p className="text-sm font-medium text-zinc-800">
                    No device actions executed yet
                  </p>
                  <p className="mt-1 text-xs text-zinc-500 max-w-sm">
                    Ask Arushi to open WhatsApp, launch YouTube, or dial a
                    number to verify live execution results here.
                  </p>
                </div>
              ) : (
                actionLog.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-xl border border-zinc-200 p-4 text-sm"
                  >
                    <div className="flex items-center justify-between gap-4">
                      <span className="font-medium text-zinc-900">
                        {item.toolName}
                      </span>
                      <span
                        className={`text-xs font-medium ${
                          item.result.executed
                            ? "text-teal-700"
                            : "text-amber-700"
                        }`}
                      >
                        {item.result.executed ? "Executed" : "Not Executed"} ·{" "}
                        {item.timestamp}
                      </span>
                    </div>
                    <p className="mt-1.5 text-zinc-700">{item.result.message}</p>
                    {Object.keys(item.args).length > 0 && (
                      <p className="mt-2 font-mono text-xs text-zinc-500 break-all">
                        {JSON.stringify(item.args)}
                      </p>
                    )}
                    {item.result.actionUrl && (
                      <a
                        href={item.result.actionUrl}
                        target={
                          item.result.actionUrl.startsWith("http")
                            ? "_blank"
                            : undefined
                        }
                        rel={
                          item.result.actionUrl.startsWith("http")
                            ? "noopener noreferrer"
                            : undefined
                        }
                        className="mt-2 inline-flex items-center gap-1.5 text-xs font-medium text-teal-800 underline underline-offset-2"
                      >
                        <span>{item.result.actionLabel || "Open Target"}</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    )}
                  </div>
                ))
              )}
            </div>
          )}

          {/* Tab 3: Contacts Management (Real User Contacts Only) */}
          {activeTab === "contacts" && (
            <div className="flex-1 overflow-y-auto p-6 space-y-6">
              <div className="text-sm text-zinc-600 leading-relaxed">
                {nativeBridgeActive
                  ? "Native Android Contacts bridge is active. Arushi queries device contacts directly through Android."
                  : "Standard web browsers cannot read phone contacts automatically. Sync contacts from Chrome on Android, import a .vcf file, or save your own contacts below for voice calling."}
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {supportsWebContactsApi && (
                  <button
                    type="button"
                    onClick={handlePickDeviceContacts}
                    className="min-h-[44px] px-4 py-2 rounded-xl bg-teal-700 text-white text-sm font-medium hover:bg-teal-800 flex items-center gap-2 transition-colors"
                  >
                    <Users className="w-4 h-4" />
                    <span>Pick Device Contacts</span>
                  </button>
                )}

                <input
                  ref={vcfInputRef}
                  type="file"
                  accept=".vcf,text/vcard"
                  onChange={handleImportVcf}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => vcfInputRef.current?.click()}
                  className="min-h-[44px] px-4 py-2 rounded-xl border border-zinc-200 text-sm font-medium text-zinc-800 hover:bg-zinc-50 flex items-center gap-2 transition-colors"
                >
                  <Upload className="w-4 h-4" />
                  <span>Import .vcf Contacts</span>
                </button>
              </div>

              {/* Add Contact Form */}
              <form
                onSubmit={handleAddContact}
                className="grid grid-cols-1 sm:grid-cols-4 gap-3 pt-4 border-t border-zinc-100"
              >
                <input
                  type="text"
                  value={newContactName}
                  onChange={(e) => setNewContactName(e.target.value)}
                  placeholder="Name (e.g. Rahul Sharma)"
                  className="min-h-[44px] px-3 py-2 rounded-xl border border-zinc-200 text-sm focus:outline-none focus:border-teal-700"
                />
                <input
                  type="text"
                  value={newContactRelation}
                  onChange={(e) => setNewContactRelation(e.target.value)}
                  placeholder="Relation (e.g. Mom)"
                  className="min-h-[44px] px-3 py-2 rounded-xl border border-zinc-200 text-sm focus:outline-none focus:border-teal-700"
                />
                <input
                  type="tel"
                  value={newContactPhone}
                  onChange={(e) => setNewContactPhone(e.target.value)}
                  placeholder="Phone (+919876543210)"
                  className="min-h-[44px] px-3 py-2 rounded-xl border border-zinc-200 text-sm font-mono focus:outline-none focus:border-teal-700"
                />
                <button
                  type="submit"
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-zinc-900 text-white text-sm font-medium hover:bg-zinc-800 flex items-center justify-center gap-1.5 transition-colors"
                >
                  <Plus className="w-4 h-4" />
                  <span>Add Contact</span>
                </button>
              </form>

              {contactFeedback && (
                <p className="text-xs text-teal-800 font-medium">
                  {contactFeedback}
                </p>
              )}

              {/* Saved Contacts List */}
              <div className="divide-y divide-zinc-100 border-t border-zinc-100">
                {contacts.length === 0 ? (
                  <p className="py-8 text-center text-sm text-zinc-500">
                    No contacts saved yet. Add contacts above or say a phone
                    number directly to Arushi.
                  </p>
                ) : (
                  contacts.map((c) => (
                    <div
                      key={c.id}
                      className="py-3 flex items-center justify-between gap-4"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-zinc-900 truncate">
                          {c.name}
                          {c.relationship ? (
                            <span className="text-zinc-500 font-normal">
                              {" "}
                              · {c.relationship}
                            </span>
                          ) : null}
                        </p>
                        <p className="text-xs font-mono tabular-nums text-zinc-500">
                          {c.phoneNumber}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <a
                          href={`tel:${c.phoneNumber}`}
                          aria-label={`Dial ${c.name}`}
                          className="min-h-[40px] min-w-[40px] rounded-lg border border-zinc-200 flex items-center justify-center text-zinc-700 hover:bg-zinc-50"
                        >
                          <Phone className="w-4 h-4" />
                        </a>
                        <button
                          type="button"
                          onClick={() =>
                            setContacts((prev) =>
                              prev.filter((item) => item.id !== c.id),
                            )
                          }
                          aria-label={`Remove ${c.name}`}
                          className="min-h-[40px] min-w-[40px] rounded-lg border border-zinc-200 flex items-center justify-center text-zinc-500 hover:text-rose-600 hover:bg-rose-50"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* Tab 4: Android APK Native Bridge Reference */}
          {activeTab === "android" && (
            <div className="flex-1 overflow-y-auto p-6 space-y-5 text-sm text-zinc-700">
              <div className="flex items-center justify-between gap-4 pb-4 border-b border-zinc-100">
                <div>
                  <p className="font-medium text-zinc-900">
                    Current Runtime Environment
                  </p>
                  <p className="text-xs text-zinc-500 mt-0.5">
                    {nativeBridgeActive
                      ? "window.AndroidBridge detected — native intents active."
                      : "Running in web browser — deep links & tel: dialer fallback active."}
                  </p>
                </div>
                <Smartphone className="w-5 h-5 text-teal-700 shrink-0" />
              </div>

              <div>
                <h3 className="font-display font-semibold text-zinc-900">
                  Android WebView @JavascriptInterface Contract
                </h3>
                <p className="mt-1 text-xs text-zinc-500 leading-relaxed">
                  When packaging this app in an Android WebView or Capacitor
                  APK, attach an interface named{" "}
                  <code className="font-mono text-zinc-800">AndroidBridge</code>{" "}
                  implementing these methods:
                </p>
                <pre className="mt-3 p-4 rounded-xl bg-zinc-900 text-zinc-100 font-mono text-xs overflow-x-auto leading-relaxed">
{`class ArushiAndroidBridge {
  @JavascriptInterface fun openWhatsApp(): String
  @JavascriptInterface fun openApp(appName: String): String
  @JavascriptInterface fun openUrl(url: String): String
  @JavascriptInterface fun makeCall(phoneNumber: String): String
  @JavascriptInterface fun callContact(contactName: String): String
  @JavascriptInterface fun searchContacts(query: String): String
}`}
                </pre>
              </div>
            </div>
          )}
        </section>
      </main>

      {/* Mobile Bottom Navigation Bar */}
      <nav
        aria-label="Mobile sections"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 bg-white/95 backdrop-blur-md border-t border-zinc-200 grid grid-cols-4 h-14"
      >
        <button
          type="button"
          onClick={() => setActiveTab("assistant")}
          className={`flex flex-col items-center justify-center gap-1 text-[11px] font-medium ${
            activeTab === "assistant" ? "text-teal-700" : "text-zinc-500"
          }`}
        >
          <Mic className="w-5 h-5" />
          <span>Voice</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("actions")}
          className={`flex flex-col items-center justify-center gap-1 text-[11px] font-medium ${
            activeTab === "actions" ? "text-teal-700" : "text-zinc-500"
          }`}
        >
          <CheckCircle2 className="w-5 h-5" />
          <span>Actions</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("contacts")}
          className={`flex flex-col items-center justify-center gap-1 text-[11px] font-medium ${
            activeTab === "contacts" ? "text-teal-700" : "text-zinc-500"
          }`}
        >
          <Users className="w-5 h-5" />
          <span>Contacts</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("android")}
          className={`flex flex-col items-center justify-center gap-1 text-[11px] font-medium ${
            activeTab === "android" ? "text-teal-700" : "text-zinc-500"
          }`}
        >
          <Smartphone className="w-5 h-5" />
          <span>Android</span>
        </button>
      </nav>

      {/* Call Confirmation Safety Dialog */}
      {pendingCall && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="call-confirm-title"
          className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-end sm:items-center justify-center p-4"
        >
          <div className="w-full max-w-md bg-white rounded-2xl border border-zinc-200 p-6 shadow-xl">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-full bg-teal-50 text-teal-700 flex items-center justify-center shrink-0">
                  <PhoneCall className="w-5 h-5" />
                </div>
                <div>
                  <h2
                    id="call-confirm-title"
                    className="font-display text-lg font-semibold text-zinc-900"
                  >
                    Call {pendingCall.displayName}?
                  </h2>
                  <p className="font-mono text-sm tabular-nums text-zinc-600 mt-0.5">
                    {pendingCall.phoneNumber}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => resolvePendingCall("cancel")}
                aria-label="Close call confirmation"
                className="min-h-[40px] min-w-[40px] rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-700"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="mt-6 flex flex-col sm:flex-row gap-2.5">
              {nativeBridgeActive && (
                <button
                  type="button"
                  onClick={() => resolvePendingCall("call")}
                  className="flex-1 min-h-[44px] px-4 py-2 rounded-xl bg-teal-700 text-white text-sm font-medium hover:bg-teal-800 transition-colors"
                >
                  Call Now
                </button>
              )}
              <button
                type="button"
                onClick={() => resolvePendingCall("dialer")}
                className="flex-1 min-h-[44px] px-4 py-2 rounded-xl bg-zinc-900 text-white text-sm font-medium hover:bg-zinc-800 transition-colors"
              >
                Open Dialer
              </button>
              <button
                type="button"
                onClick={() => resolvePendingCall("cancel")}
                className="min-h-[44px] px-4 py-2 rounded-xl border border-zinc-200 text-sm font-medium text-zinc-700 hover:bg-zinc-50 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
