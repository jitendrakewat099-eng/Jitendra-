export interface ContactEntry {
  id: string;
  name: string;
  phoneNumber: string;
  relationship?: string;
}

export interface NativeBridgeResult {
  executed?: boolean;
  installed?: boolean;
  status?: string;
  mode?: string;
  message?: string;
  phoneNumber?: string;
  contact?: ContactEntry;
  matches?: ContactEntry[];
}

export interface AndroidNativeBridge {
  openApp?: (appName: string) => boolean | string | NativeBridgeResult;
  makeCall?: (phoneNumber: string) => boolean | string | NativeBridgeResult;
  callContact?: (contactName: string) => boolean | string | NativeBridgeResult;
  openWhatsApp?: () => boolean | string | NativeBridgeResult;
  openUrl?: (url: string) => boolean | string | NativeBridgeResult;
  searchContacts?: (query: string) => string | ContactEntry[];
  requestContactsPermission?: () => boolean | string | Promise<boolean>;
  hasContactsPermission?: () => boolean;
}

declare global {
  interface Window {
    AndroidBridge?: AndroidNativeBridge;
    ArushiNative?: AndroidNativeBridge;
    Capacitor?: {
      isNativePlatform?: () => boolean;
      Plugins?: {
        ArushiActions?: AndroidNativeBridge;
      };
    };
  }
}

export type ToolName =
  | "openWhatsApp"
  | "openApp"
  | "openUrl"
  | "makeCall"
  | "callContact";

export interface ActionExecutionResult {
  executed: boolean;
  status:
    | "completed"
    | "dialer_opened"
    | "browser_opened"
    | "multiple_matches"
    | "not_found"
    | "not_installed"
    | "contacts_unavailable"
    | "unsupported_in_browser"
    | "invalid_input"
    | "cancelled"
    | "error";
  mode: "native" | "dialer" | "browser_link" | "none";
  message: string;
  actionUrl?: string;
  actionLabel?: string;
  phoneNumber?: string;
  contact?: ContactEntry;
  matches?: ContactEntry[];
}

export interface PendingCallConfirmation {
  id: string;
  displayName: string;
  phoneNumber: string;
  resolve: (decision: "call" | "dialer" | "cancel") => void;
}

export function getNativeBridge(): AndroidNativeBridge | null {
  if (typeof window === "undefined") return null;
  if (window.AndroidBridge) return window.AndroidBridge;
  if (window.ArushiNative) return window.ArushiNative;
  if (window.Capacitor?.Plugins?.ArushiActions) {
    return window.Capacitor.Plugins.ArushiActions;
  }
  return null;
}

export function hasNativeBridge(): boolean {
  return getNativeBridge() !== null;
}

function parseBridgeReturn(raw: unknown): NativeBridgeResult {
  if (typeof raw === "boolean") {
    return { executed: raw };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "true") return { executed: true };
    if (trimmed === "false") return { executed: false };
    try {
      const parsed = JSON.parse(trimmed) as NativeBridgeResult;
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    } catch {
      return { executed: true, message: trimmed };
    }
  }
  if (raw && typeof raw === "object") {
    return raw as NativeBridgeResult;
  }
  return { executed: false };
}

export function validateSafeHttpUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("data:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("file:")
  ) {
    return null;
  }

  const candidate =
    lower.startsWith("http://") || lower.startsWith("https://")
      ? trimmed
      : `https://${trimmed}`;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function normalizePhoneNumber(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 3 || digits.length > 15) {
    return null;
  }
  return hasPlus ? `+${digits}` : digits;
}

function triggerAnchorNavigation(href: string, newTab: boolean): boolean {
  try {
    const anchor = document.createElement("a");
    anchor.href = href;
    if (newTab) {
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
    }
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    return true;
  } catch {
    return false;
  }
}

const WEB_APP_URLS: Record<string, { label: string; url: string }> = {
  youtube: { label: "YouTube", url: "https://www.youtube.com" },
  instagram: { label: "Instagram", url: "https://www.instagram.com" },
  gmail: { label: "Gmail", url: "https://mail.google.com" },
  mail: { label: "Gmail", url: "https://mail.google.com" },
  maps: { label: "Google Maps", url: "https://maps.google.com" },
  "google maps": { label: "Google Maps", url: "https://maps.google.com" },
  spotify: { label: "Spotify", url: "https://open.spotify.com" },
  telegram: { label: "Telegram", url: "https://web.telegram.org" },
  x: { label: "X", url: "https://x.com" },
  twitter: { label: "X", url: "https://x.com" },
  facebook: { label: "Facebook", url: "https://www.facebook.com" },
  linkedin: { label: "LinkedIn", url: "https://www.linkedin.com" },
  calendar: { label: "Google Calendar", url: "https://calendar.google.com" },
  drive: { label: "Google Drive", url: "https://drive.google.com" },
  meet: { label: "Google Meet", url: "https://meet.google.com" },
};

const RELATIONSHIP_SYNONYMS: string[][] = [
  ["mom", "mummy", "mommy", "mother", "ma", "maa", "ammi", "aai"],
  ["dad", "papa", "daddy", "father", "abbu", "baba"],
  ["brother", "bhai", "bhaiya"],
  ["sister", "behen", "didi", "sis"],
  ["husband", "pati"],
  ["wife", "patni"],
];

function expandSearchTerms(query: string): string[] {
  const norm = query.trim().toLowerCase();
  if (!norm) return [];
  const terms = new Set<string>([norm]);
  for (const group of RELATIONSHIP_SYNONYMS) {
    if (group.includes(norm)) {
      for (const alias of group) terms.add(alias);
    }
  }
  return Array.from(terms);
}

export function searchLocalContacts(
  contacts: ContactEntry[],
  query: string,
): ContactEntry[] {
  const terms = expandSearchTerms(query);
  if (terms.length === 0) return [];

  const exactMatches = contacts.filter((c) => {
    const nameLower = c.name.trim().toLowerCase();
    const relLower = (c.relationship || "").trim().toLowerCase();
    return terms.some((t) => nameLower === t || relLower === t);
  });

  if (exactMatches.length > 0) {
    return exactMatches;
  }

  return contacts.filter((c) => {
    const nameLower = c.name.trim().toLowerCase();
    const relLower = (c.relationship || "").trim().toLowerCase();
    return terms.some(
      (t) => nameLower.includes(t) || (relLower.length > 0 && relLower.includes(t)),
    );
  });
}

export function parseVCardContacts(vcfContent: string): ContactEntry[] {
  const entries: ContactEntry[] = [];
  const cards = vcfContent.split(/BEGIN:VCARD/i).slice(1);
  cards.forEach((card, index) => {
    const fnMatch = card.match(/^FN(?:;[^:]*)?:(.+)$/im);
    const telMatch = card.match(/^TEL(?:;[^:]*)?:(.+)$/im);
    const name = fnMatch?.[1]?.trim();
    const rawPhone = telMatch?.[1]?.trim();
    const normalized = rawPhone ? normalizePhoneNumber(rawPhone) : null;
    if (name && normalized) {
      entries.push({
        id: `vcf_${Date.now()}_${index}`,
        name,
        phoneNumber: normalized,
      });
    }
  });
  return entries;
}

export interface ExecuteActionContext {
  contacts: ContactEntry[];
  requireCallConfirmation: boolean;
  requestCallConfirmation: (
    displayName: string,
    phoneNumber: string,
  ) => Promise<"call" | "dialer" | "cancel">;
}

export async function executeDeviceAction(
  toolName: ToolName,
  args: Record<string, unknown>,
  ctx: ExecuteActionContext,
): Promise<ActionExecutionResult> {
  const bridge = getNativeBridge();

  if (toolName === "openWhatsApp") {
    if (bridge?.openWhatsApp) {
      try {
        const res = parseBridgeReturn(bridge.openWhatsApp());
        if (res.installed === false) {
          return {
            executed: false,
            status: "not_installed",
            mode: "native",
            message: res.message || "WhatsApp is not installed on this device.",
          };
        }
        if (res.executed) {
          return {
            executed: true,
            status: "completed",
            mode: "native",
            message: res.message || "Opened WhatsApp via Android bridge.",
          };
        }
        return {
          executed: false,
          status: "error",
          mode: "native",
          message: res.message || "Could not open WhatsApp on this device.",
        };
      } catch (err) {
        return {
          executed: false,
          status: "error",
          mode: "native",
          message:
            err instanceof Error
              ? err.message
              : "Failed to invoke native WhatsApp bridge.",
        };
      }
    }

    const isAndroidUa =
      typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
    const url = isAndroidUa ? "whatsapp://send" : "https://wa.me/";
    const clicked = triggerAnchorNavigation(url, !isAndroidUa);
    return {
      executed: clicked,
      status: clicked ? "browser_opened" : "error",
      mode: clicked ? "browser_link" : "none",
      actionUrl: "https://wa.me/",
      actionLabel: "Open WhatsApp",
      message: clicked
        ? "Triggered WhatsApp link from the browser. If WhatsApp is not installed or the browser blocked opening it, use the Open WhatsApp link on screen."
        : "Browser could not trigger the WhatsApp link.",
    };
  }

  if (toolName === "openApp") {
    const rawApp = typeof args.appName === "string" ? args.appName.trim() : "";
    if (!rawApp) {
      return {
        executed: false,
        status: "invalid_input",
        mode: "none",
        message: "No application name was specified.",
      };
    }

    const normalized = rawApp.toLowerCase();
    if (normalized === "whatsapp" || normalized === "whats app") {
      return executeDeviceAction("openWhatsApp", {}, ctx);
    }

    if (bridge?.openApp) {
      try {
        const res = parseBridgeReturn(bridge.openApp(rawApp));
        if (res.installed === false) {
          return {
            executed: false,
            status: "not_installed",
            mode: "native",
            message: res.message || `${rawApp} is not installed on this device.`,
          };
        }
        if (res.executed) {
          return {
            executed: true,
            status: "completed",
            mode: "native",
            message: res.message || `Opened ${rawApp} via Android bridge.`,
          };
        }
        return {
          executed: false,
          status: "error",
          mode: "native",
          message: res.message || `Could not open ${rawApp}.`,
        };
      } catch (err) {
        return {
          executed: false,
          status: "error",
          mode: "native",
          message:
            err instanceof Error
              ? err.message
              : `Native bridge error while opening ${rawApp}.`,
        };
      }
    }

    const webTarget = WEB_APP_URLS[normalized];
    if (webTarget) {
      const clicked = triggerAnchorNavigation(webTarget.url, true);
      return {
        executed: clicked,
        status: clicked ? "browser_opened" : "error",
        mode: clicked ? "browser_link" : "none",
        actionUrl: webTarget.url,
        actionLabel: `Open ${webTarget.label}`,
        message: clicked
          ? `Opened ${webTarget.label} in the browser.`
          : `Could not open ${webTarget.label} from the browser.`,
      };
    }

    return {
      executed: false,
      status: "unsupported_in_browser",
      mode: "none",
      message: `A standard web browser cannot launch native device apps like "${rawApp}". Install or run Arushi inside the Android app wrapper to open ${rawApp}.`,
    };
  }

  if (toolName === "openUrl") {
    const rawUrl = typeof args.url === "string" ? args.url : "";
    const safeUrl = validateSafeHttpUrl(rawUrl);
    if (!safeUrl) {
      return {
        executed: false,
        status: "invalid_input",
        mode: "none",
        message: "Only valid http:// or https:// URLs can be opened.",
      };
    }

    if (bridge?.openUrl) {
      try {
        const res = parseBridgeReturn(bridge.openUrl(safeUrl));
        return {
          executed: Boolean(res.executed),
          status: res.executed ? "completed" : "error",
          mode: "native",
          actionUrl: safeUrl,
          actionLabel: "Open Link",
          message:
            res.message ||
            (res.executed ? `Opened ${safeUrl}.` : `Failed to open ${safeUrl}.`),
        };
      } catch (err) {
        return {
          executed: false,
          status: "error",
          mode: "native",
          message:
            err instanceof Error ? err.message : "Failed to open URL natively.",
        };
      }
    }

    const clicked = triggerAnchorNavigation(safeUrl, true);
    return {
      executed: clicked,
      status: clicked ? "browser_opened" : "error",
      mode: clicked ? "browser_link" : "none",
      actionUrl: safeUrl,
      actionLabel: "Open Link",
      message: clicked
        ? `Opened ${safeUrl} in a new tab.`
        : `Browser prevented opening ${safeUrl}.`,
    };
  }

  if (toolName === "makeCall") {
    const rawPhone =
      typeof args.phoneNumber === "string" ? args.phoneNumber : "";
    const normalized = normalizePhoneNumber(rawPhone);
    if (!normalized) {
      return {
        executed: false,
        status: "invalid_input",
        mode: "none",
        message: "The supplied phone number is invalid.",
      };
    }

    return initiateCallWithSafety(normalized, normalized, ctx, bridge);
  }

  if (toolName === "callContact") {
    const contactName =
      typeof args.contactName === "string" ? args.contactName.trim() : "";
    if (!contactName) {
      return {
        executed: false,
        status: "invalid_input",
        mode: "none",
        message: "No contact name was provided.",
      };
    }

    // 1. Native Android bridge contact search if available
    if (bridge?.searchContacts) {
      try {
        if (
          bridge.hasContactsPermission &&
          !bridge.hasContactsPermission() &&
          bridge.requestContactsPermission
        ) {
          await bridge.requestContactsPermission();
        }
        const rawContacts = bridge.searchContacts(contactName);
        const matches: ContactEntry[] =
          typeof rawContacts === "string"
            ? (JSON.parse(rawContacts) as ContactEntry[])
            : Array.isArray(rawContacts)
              ? rawContacts
              : [];

        if (matches.length === 0) {
          return {
            executed: false,
            status: "not_found",
            mode: "native",
            message: `No contact matching "${contactName}" was found on the device.`,
          };
        }
        if (matches.length > 1) {
          return {
            executed: false,
            status: "multiple_matches",
            mode: "native",
            matches,
            message: `Found ${matches.length} contacts matching "${contactName}": ${matches.map((m) => m.name).join(", ")}. Ask the user which one to call.`,
          };
        }
        const match = matches[0];
        const callRes = await initiateCallWithSafety(
          match.name,
          match.phoneNumber,
          ctx,
          bridge,
        );
        return { ...callRes, contact: match };
      } catch (err) {
        return {
          executed: false,
          status: "error",
          mode: "native",
          message:
            err instanceof Error
              ? err.message
              : "Failed to search device contacts via Android bridge.",
        };
      }
    }

    // 2. Native bridge direct callContact fallback if searchContacts wasn't separated
    if (bridge?.callContact) {
      try {
        const res = parseBridgeReturn(bridge.callContact(contactName));
        if (res.status === "multiple_matches" && Array.isArray(res.matches)) {
          return {
            executed: false,
            status: "multiple_matches",
            mode: "native",
            matches: res.matches,
            message:
              res.message ||
              `Multiple contacts matched "${contactName}". Ask the user which one to call.`,
          };
        }
        if (res.status === "not_found") {
          return {
            executed: false,
            status: "not_found",
            mode: "native",
            message:
              res.message ||
              `No contact matching "${contactName}" was found.`,
          };
        }
        return {
          executed: Boolean(res.executed),
          status: res.executed ? "completed" : "error",
          mode: "native",
          contact: res.contact,
          phoneNumber: res.phoneNumber,
          message:
            res.message ||
            (res.executed
              ? `Calling ${contactName}.`
              : `Could not call ${contactName}.`),
        };
      } catch (err) {
        return {
          executed: false,
          status: "error",
          mode: "native",
          message:
            err instanceof Error
              ? err.message
              : "Failed to call contact via Android bridge.",
        };
      }
    }

    // 3. Browser-side user-imported / synced contacts (never fabricated mock data)
    if (ctx.contacts.length > 0) {
      const matches = searchLocalContacts(ctx.contacts, contactName);
      if (matches.length === 0) {
        return {
          executed: false,
          status: "not_found",
          mode: "none",
          message: `No contact matching "${contactName}" was found in your synced contacts.`,
        };
      }
      if (matches.length > 1) {
        return {
          executed: false,
          status: "multiple_matches",
          mode: "none",
          matches,
          message: `Found ${matches.length} contacts matching "${contactName}": ${matches.map((m) => m.name).join(", ")}. Ask the user which one they want to call.`,
        };
      }
      const match = matches[0];
      const callRes = await initiateCallWithSafety(
        match.name,
        match.phoneNumber,
        ctx,
        null,
      );
      return { ...callRes, contact: match };
    }

    // 4. Honest unsupported response when running in a standard browser without contacts
    return {
      executed: false,
      status: "contacts_unavailable",
      mode: "none",
      message: `A regular web browser cannot read your phone contacts to look up "${contactName}". Use the Android APK bridge, import/sync your contacts in the Contacts panel, or say the phone number directly.`,
    };
  }

  return {
    executed: false,
    status: "error",
    mode: "none",
    message: "Unsupported action requested.",
  };
}

async function initiateCallWithSafety(
  displayName: string,
  phoneNumber: string,
  ctx: ExecuteActionContext,
  bridge: AndroidNativeBridge | null,
): Promise<ActionExecutionResult> {
  const normalized = normalizePhoneNumber(phoneNumber);
  if (!normalized) {
    return {
      executed: false,
      status: "invalid_input",
      mode: "none",
      message: "Invalid phone number.",
    };
  }

  let chosenMode: "call" | "dialer" = bridge?.makeCall ? "call" : "dialer";

  if (ctx.requireCallConfirmation) {
    const decision = await ctx.requestCallConfirmation(displayName, normalized);
    if (decision === "cancel") {
      return {
        executed: false,
        status: "cancelled",
        mode: "none",
        phoneNumber: normalized,
        message: `Call to ${displayName} (${normalized}) was cancelled by the user.`,
      };
    }
    chosenMode = decision;
  }

  if (chosenMode === "call" && bridge?.makeCall) {
    try {
      const res = parseBridgeReturn(bridge.makeCall(normalized));
      if (res.executed) {
        return {
          executed: true,
          status: "completed",
          mode: "native",
          phoneNumber: normalized,
          actionUrl: `tel:${normalized}`,
          actionLabel: `Call ${displayName}`,
          message:
            res.message || `Calling ${displayName} (${normalized}) via Android.`,
        };
      }
      // If direct calling wasn't permitted, fall back to pre-filled phone dialer
    } catch {
      // Fall back to dialer URI
    }
  }

  const telUri = `tel:${normalized}`;
  const triggered = triggerAnchorNavigation(telUri, false);
  return {
    executed: triggered,
    status: triggered ? "dialer_opened" : "error",
    mode: triggered ? "dialer" : "none",
    phoneNumber: normalized,
    actionUrl: telUri,
    actionLabel: `Dial ${displayName}`,
    message: triggered
      ? `Opened the phone dialer pre-filled with ${displayName} (${normalized}).`
      : `Browser blocked opening the dialer for ${normalized}.`,
  };
}
