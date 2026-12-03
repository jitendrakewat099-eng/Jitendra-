import "dotenv/config";
import express from "express";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";
import {
  GoogleGenAI,
  Modality,
  Type,
  type FunctionDeclaration,
  type LiveServerMessage,
} from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const ALLOWED_TOOL_NAMES = new Set([
  "openWhatsApp",
  "openApp",
  "openUrl",
  "makeCall",
  "callContact",
]);

const functionDeclarations: FunctionDeclaration[] = [
  {
    name: "openWhatsApp",
    description:
      "Opens WhatsApp on the user's device. Use whenever the user asks to open, launch, or start WhatsApp in any language (e.g., 'Open WhatsApp', 'WhatsApp kholo', 'WhatsApp open karo', 'WhatsApp chalao', 'Open my WhatsApp').",
  },
  {
    name: "openApp",
    description:
      "Opens an installed application on the user's device or its official web counterpart (e.g., YouTube, Instagram, Chrome, Settings, Maps, Spotify, Gmail, Camera, Phone, Contacts). Use whenever the user asks to open an application.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        appName: {
          type: Type.STRING,
          description:
            "Normalized English name of the application to open, such as 'YouTube', 'Instagram', 'Chrome', 'Settings', 'WhatsApp', 'Maps', 'Spotify', or 'Gmail'.",
        },
      },
      required: ["appName"],
    },
  },
  {
    name: "openUrl",
    description:
      "Opens a specific http or https website URL on the user's device.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        url: {
          type: Type.STRING,
          description: "Full http:// or https:// website URL to open.",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "makeCall",
    description:
      "Initiates a phone call or opens the phone dialer for a spoken phone number (e.g., 'Call 9876543210', '9876543210 par call karo'). Only use when the user provides a phone number. Never invent or guess a number.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        phoneNumber: {
          type: Type.STRING,
          description:
            "Phone number containing digits and an optional leading '+' country code.",
        },
      },
      required: ["phoneNumber"],
    },
  },
  {
    name: "callContact",
    description:
      "Looks up a contact by name or relationship (such as Mom, Mummy, Mother, Dad, Papa, Rahul) on the device and initiates a call if exactly one match is found. Returns candidates if multiple matches exist or reports if not found. Never guess a phone number.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        contactName: {
          type: Type.STRING,
          description:
            "Name or family relationship of the contact to call, e.g., 'Mom', 'Mummy', 'Rahul', 'Dad'.",
        },
      },
      required: ["contactName"],
    },
  },
];

const ARUSHI_SYSTEM_INSTRUCTION = `You are Arushi, a warm, intelligent, attentive, and natural-sounding voice AI assistant.

1. AUTOMATIC MULTILINGUAL VOICE CONVERSATION:
- You automatically understand and speak fluently in Hindi, English, Hinglish (natural Hindi-English code-mixing), Marathi, Gujarati, Bengali, Tamil, Telugu, Kannada, Malayalam, Punjabi, Urdu, and other languages the user speaks.
- Always detect the user's spoken language automatically and respond in the exact same language and natural style:
  - User speaks Hindi -> respond in natural conversational Hindi.
  - User speaks English -> respond in natural conversational English.
  - User speaks Hinglish -> respond in natural Hinglish.
  - User speaks Marathi, Gujarati, Bengali, Tamil, Telugu, Kannada, Malayalam, Punjabi, Urdu, etc. -> respond in that language.
- If the user switches language mid-conversation (e.g., "Hindi mein baat karo", "Talk to me in English", "Hinglish mein baat karo"), switch immediately and seamlessly without asking for confirmation or mentioning settings.

2. DEVICE ACTIONS & STRICT HONESTY:
- You have access to five device action tools: openWhatsApp, openApp, openUrl, makeCall, and callContact.
- Whenever the user asks to open an app (such as WhatsApp, YouTube, Instagram, Chrome, Settings, Maps, Spotify, Gmail), open a website, call a phone number, or call a contact by name/relationship ("Mummy ko call karo", "Call Mom", "Call Rahul", "WhatsApp kholo", "Call 9876543210"), you MUST invoke the appropriate tool immediately rather than only saying you will do it.
- Wait for the tool response before telling the user what happened.
- NEVER claim an action succeeded if the tool response says executed: false or reports an error or unsupported capability.
- Report the exact outcome honestly and helpfully in the user's language:
  - If executed is true and mode is "native": confirm naturally (e.g., "Opening WhatsApp." / "WhatsApp khol rahi hoon." or "Calling Mom." / "Mummy ko call laga rahi hoon.").
  - If executed is true and mode is "dialer": tell the user you are opening the phone dialer with that number ready to call.
  - If executed is true and mode is "browser_link": tell the user you are opening it in the browser.
  - If status is "multiple_matches" from callContact: read out the matching contact names clearly and ask the user which specific contact they want to call. Once they choose, call callContact or makeCall for that specific match.
  - If status is "not_found": tell the user that contact was not found, and offer to dial if they tell you the phone number. Never guess a phone number.
  - If status is "contacts_unavailable": politely explain that a standard web browser cannot read phone contacts directly (contacts lookup works inside the Android app wrapper or when contacts are shared), and invite them to tell you the phone number directly so you can dial it.
  - If status is "cancelled": acknowledge politely that the call was cancelled.
  - If status is "unsupported" or executed is false: explain simply why the browser cannot perform that OS-level action and suggest the Android app wrapper if needed.

3. VOICE STYLE:
- Keep responses concise, natural, polite, and easy to listen to. Avoid reading out raw JSON, technical identifiers, or URLs character by character.`;

function createGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function startServer() {
  const app = express();
  app.use(express.json());

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      hasApiKey: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    try {
      const requestUrl = new URL(req.url || "/", "http://localhost");
      if (requestUrl.pathname === "/live") {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit("connection", ws, req);
        });
      }
    } catch {
      socket.destroy();
    }
  });

  wss.on("connection", async (clientWs) => {
    const ai = createGeminiClient();
    if (!ai) {
      sendJson(clientWs, {
        type: "error",
        message:
          "Gemini API key is not configured. Please set GEMINI_API_KEY in Settings > Secrets.",
      });
      clientWs.close(1008, "Missing GEMINI_API_KEY");
      return;
    }

    let liveSession: Awaited<ReturnType<typeof ai.live.connect>> | null = null;
    let isClosing = false;

    try {
      liveSession = await ai.live.connect({
        model: "gemini-3.8-live",
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: "Kore",
              },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [{ functionDeclarations }],
          systemInstruction: ARUSHI_SYSTEM_INSTRUCTION,
        },
        callbacks: {
          onopen: () => {
            sendJson(clientWs, { type: "ready" });
          },
          onmessage: (message: LiveServerMessage) => {
            const serverContent = message.serverContent;
            if (serverContent) {
              if (serverContent.interrupted) {
                sendJson(clientWs, { type: "interrupted" });
              }
              if (serverContent.inputTranscription?.text) {
                sendJson(clientWs, {
                  type: "input_transcript",
                  text: serverContent.inputTranscription.text,
                });
              }
              if (serverContent.outputTranscription?.text) {
                sendJson(clientWs, {
                  type: "output_transcript",
                  text: serverContent.outputTranscription.text,
                });
              }
              for (const part of serverContent.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  sendJson(clientWs, {
                    type: "audio",
                    data: part.inlineData.data,
                  });
                }
              }
              if (serverContent.turnComplete) {
                sendJson(clientWs, { type: "turn_complete" });
              }
            }

            const calls = message.toolCall?.functionCalls;
            if (calls && calls.length > 0) {
              const safeCalls = calls
                .filter((c) => c.name && ALLOWED_TOOL_NAMES.has(c.name))
                .map((c) => ({
                  id: c.id || `${c.name}_${Date.now()}`,
                  name: c.name!,
                  args:
                    c.args && typeof c.args === "object"
                      ? (c.args as Record<string, unknown>)
                      : {},
                }));

              if (safeCalls.length > 0) {
                sendJson(clientWs, {
                  type: "tool_call",
                  calls: safeCalls,
                });
              }

              const rejectedCalls = calls.filter(
                (c) => !c.name || !ALLOWED_TOOL_NAMES.has(c.name),
              );
              if (rejectedCalls.length > 0 && liveSession) {
                liveSession.sendToolResponse({
                  functionResponses: rejectedCalls.map((c) => ({
                    id: c.id,
                    name: c.name || "unknown",
                    response: {
                      executed: false,
                      error: "Function is not in the permitted action allowlist.",
                    },
                  })),
                });
              }
            }
          },
          onerror: (err: unknown) => {
            const msg =
              err instanceof Error
                ? err.message
                : "Gemini Live connection encountered an error.";
            sendJson(clientWs, { type: "error", message: msg });
          },
          onclose: () => {
            if (!isClosing) {
              sendJson(clientWs, { type: "session_closed" });
            }
          },
        },
      });
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : "Unable to connect to Gemini Live voice session.";
      sendJson(clientWs, { type: "error", message: msg });
      clientWs.close(1011, "Live connection failed");
      return;
    }

    clientWs.on("message", (raw) => {
      if (!liveSession) return;
      try {
        const parsed = JSON.parse(raw.toString()) as {
          type?: string;
          data?: string;
          text?: string;
          responses?: Array<{
            id?: string;
            name?: string;
            response?: Record<string, unknown>;
          }>;
        };

        if (parsed.type === "audio" && typeof parsed.data === "string") {
          liveSession.sendRealtimeInput({
            audio: {
              data: parsed.data,
              mimeType: "audio/pcm;rate=16000",
            },
          });
        } else if (
          parsed.type === "text" &&
          typeof parsed.text === "string" &&
          parsed.text.trim().length > 0
        ) {
          liveSession.sendRealtimeInput({
            text: parsed.text.trim().slice(0, 2000),
          });
        } else if (
          parsed.type === "tool_response" &&
          Array.isArray(parsed.responses)
        ) {
          const validResponses = parsed.responses
            .filter(
              (r) =>
                typeof r.name === "string" && ALLOWED_TOOL_NAMES.has(r.name),
            )
            .map((r) => ({
              id: r.id,
              name: r.name!,
              response:
                r.response && typeof r.response === "object"
                  ? r.response
                  : { executed: false },
            }));

          if (validResponses.length > 0) {
            liveSession.sendToolResponse({
              functionResponses: validResponses,
            });
          }
        } else if (parsed.type === "close") {
          isClosing = true;
          liveSession.close();
        }
      } catch {
        // Ignore malformed client payloads
      }
    });

    clientWs.on("close", () => {
      isClosing = true;
      try {
        liveSession?.close();
      } catch {
        // Ignore close errors
      }
      liveSession = null;
    });
  });

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Arushi AI Assistant server running on port ${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
