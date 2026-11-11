import { useEffect, useRef } from "react";

// ---------------------------------------------------------------------------
// Unity Chat hook (Unity text/voice prompt → ElevenLabs agent)
//
// Unity sends a chat prompt over the SAME persistent XR Socket.IO connection
// that useSketchToReal uses, but with a different payload shape. The raw frame
// Unity emits looks like:
//
//   {"type":"message", "data":{"type":"chat", "data":"<text here>"}}
//
// i.e. on the shared Socket.IO "message" event, the payload argument is
// `{ type: "chat", data: "<text>" }`, where <text> is a prompt the user typed
// (or dictated by voice) inside Unity. We extract that text and forward it to
// the ElevenLabs agent as a user turn (sendUserMessage), so the agent responds
// out loud exactly as if the user had spoken it.
//
// Engine.IO v4 framing (same as useSketchToReal): "0"=open, "2"=ping→"3"pong,
// "40"=SIO connect, "42"=SIO event, "41"=SIO disconnect.
// ---------------------------------------------------------------------------

const XR_WS_URL =
    import.meta.env.VITE_XR_WS_URL ||
    "wss://xr-api.fxwebapps.com/socket.io/?EIO=4&transport=websocket";

// The shared Socket.IO event Unity emits on (same as the sketch flow).
const INBOUND_EVENT = "message";

// Pull the chat text out of whatever Unity sent on the "message" event.
// Handles:
//   - object form:  { type: "chat", data: "<text>" }
//   - custom string: "{type:chat,data:<text>}"  (NOT valid JSON — no quotes)
// Returns null for anything that isn't clearly a chat payload (e.g. sketch
// images or result URLs), so we don't accidentally forward noise to the agent.
function extractChatText(arg: any): string | null {
    if (arg == null) return null;

    // Object form: { type: "chat", data: "<text>" }.
    if (typeof arg === "object") {
        const type = String(arg.type ?? "").toLowerCase();
        if (type !== "chat") return null;
        const d = arg.data ?? arg.text ?? arg.message;
        if (typeof d === "string") {
            const t = d.trim();
            return t || null;
        }
        return null;
    }

    if (typeof arg !== "string") return null;
    const s = arg.trim();
    if (!s) return null;

    // Custom wrapper "{type:chat,data:<text>}" (NOT JSON — no quotes). Only act
    // on it when it's explicitly a chat payload, then take everything after the
    // FIRST "data:" key and strip a trailing "}".
    if (/\btype\s*:\s*chat\b/i.test(s) && s.includes("data:")) {
        const after = s.slice(s.indexOf("data:") + "data:".length);
        const cleaned = after.replace(/}\s*$/, "").trim();
        if (cleaned) return cleaned;
    }

    return null;
}

interface UseUnityChatArgs {
    // Forward the Unity prompt to the ElevenLabs agent as a user turn so it
    // responds out loud. Wire this to useElevenLabs.sendUserMessage.
    onChat: (text: string) => void;
    // Master switch — only listen while enabled (e.g. after the session starts).
    enabled?: boolean;
}

export const useUnityChat = ({ onChat, enabled = true }: UseUnityChatArgs) => {
    // onChat can change identity across renders; read it from a ref so the
    // socket effect doesn't need to tear down/reconnect when it does.
    const onChatRef = useRef(onChat);
    useEffect(() => {
        onChatRef.current = onChat;
    }, [onChat]);

    useEffect(() => {
        if (!enabled) return;

        let ws: WebSocket | null = null;
        let closedByUs = false;
        let reconnectTimer: number | undefined;

        const handleChat = (text: string) => {
            if (!text || typeof text !== "string") return;
            console.log(
                "[UnityChat] 💬 forwarding Unity prompt to agent →",
                text.slice(0, 120) + (text.length > 120 ? "…" : ""),
            );
            onChatRef.current?.(text);
        };

        const connect = () => {
            console.log("[UnityChat] connecting to XR socket…", XR_WS_URL);
            try {
                ws = new WebSocket(XR_WS_URL);
            } catch (err) {
                console.warn("[UnityChat] could not open socket", err);
                scheduleReconnect();
                return;
            }

            ws.addEventListener("open", () => {
                console.log("[UnityChat] 🔌 WebSocket OPEN →", XR_WS_URL);
            });

            ws.addEventListener("message", ({ data }) => {
                if (typeof data !== "string") return;
                const eioType = data[0];

                if (eioType === "0") {
                    // Engine.IO open → connect to Socket.IO default namespace.
                    ws?.send("40");
                } else if (eioType === "2") {
                    // Engine.IO ping → pong (keeps the connection alive).
                    ws?.send("3");
                } else if (data.startsWith("40")) {
                    console.log(
                        "[UnityChat] ✅ Socket.IO namespace CONNECTED — listening for chat",
                    );
                } else if (data.startsWith("42")) {
                    // Socket.IO event frame: 42["<event>",<payload>]
                    let eventName: any = "(unknown)";
                    let arg: any;
                    try {
                        const payload = JSON.parse(data.slice(2));
                        eventName = Array.isArray(payload)
                            ? payload[0]
                            : "(not an array)";
                        arg = Array.isArray(payload) ? payload[1] : undefined;
                    } catch {
                        // Unity's custom payload may not be valid JSON; fall
                        // back to extracting the event name and handing the raw
                        // remainder to the chat parser.
                        const m = data
                            .slice(2)
                            .match(/^\s*\[\s*"([^"]+)"\s*,/);
                        eventName = m ? m[1] : "(unparsed)";
                        arg = data.slice(2);
                    }

                    const nameMatches =
                        typeof eventName === "string" &&
                        eventName.toLowerCase() === INBOUND_EVENT.toLowerCase();

                    if (nameMatches) {
                        const text = extractChatText(arg);
                        if (text) handleChat(text);
                    }
                }
            });

            ws.addEventListener("close", (e) => {
                console.log(
                    `[UnityChat] 🔌 WebSocket CLOSED (code=${e.code}, clean=${e.wasClean})`,
                );
                if (!closedByUs) scheduleReconnect();
            });

            ws.addEventListener("error", (e) => {
                console.warn("[UnityChat] ⚠️ socket error", e);
            });
        };

        const scheduleReconnect = () => {
            if (closedByUs) return;
            reconnectTimer = window.setTimeout(() => {
                if (!closedByUs) connect();
            }, 3000);
        };

        connect();

        // Dev-only console bridge: simulate a Unity chat message without the
        // network, e.g. window.__sendUnityChat("what's the weather?")
        if (import.meta.env.DEV) {
            (window as any).__sendUnityChat = (text: string) =>
                handleChat(text);
        }

        return () => {
            if (import.meta.env.DEV) {
                delete (window as any).__sendUnityChat;
            }
            closedByUs = true;
            if (reconnectTimer) window.clearTimeout(reconnectTimer);
            try {
                ws?.close();
            } catch {
                // ignore
            }
        };
    }, [enabled]);
};

