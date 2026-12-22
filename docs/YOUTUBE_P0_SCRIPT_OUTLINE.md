# Voice Trip Concierge — Human-Narrated Walkthrough Video Script (~1:45)

Target length: ~1:45 (under 2:00). English. Public YouTube. Narrated by Mark Yukhimets in his own voice.

SHOT 1 (0:00–0:25) — Screen recording of voicetrip.tech loaded live in Chrome, address bar visible showing HTTPS and real domain. Highlight the clean voice/itinerary screen and hybrid AI badge.

Narration: "Hey everyone, I'm Mark. This is Voice Trip Concierge, live in production at voicetrip.tech. Most trip planners make you juggle maps, weather, and hours across five tabs. Voice Trip Concierge lets you speak or type your day, hear it narrated aloud, and catch closures or rain before you leave—with one-tap approval before anything changes."

SHOT 2 (0:25–0:55) — Enter or speak a real trip query (e.g., a rainy afternoon itinerary in Seattle or Portland) on voicetrip.tech. Open DevTools Network tab (or terminal side-by-side) showing the live POST https://voicetrip.tech/api/agent-router/v1/chat/completions request returning HTTP 200 and the itinerary updating with real OpenStreetMap/OSRM/Open-Meteo data.

Narration: "Here's a live trip request hitting our production site right now. Under the hood, Firebase AI Logic runs hybrid on-device and cloud inference, while OpenStreetMap, OSRM, and Open-Meteo ground every stop, drive time, and weather window. And for the Open Agentic Web, our public manifests and production agent router at /api/agent-router/v1/chat/completions answer real requests live with zero mocks."

SHOT 3 (0:55–1:20) — Show terminal output of the four live production probes against https://voicetrip.tech/api/agent-router/v1/chat/completions for grok-3-mini-fast, grok-3-mini, grok-4.3, and grok-4.7, each clearly showing HTTP 200 and "OK".

Narration: "To verify production reliability end-to-end, here are live probes against voicetrip.tech across all four configured models—grok-3-mini-fast, grok-3-mini, grok-4.3, and grok-4.7. Every single one returns HTTP 200 in production."

SHOT 4 (1:20–1:45) — Show the conformance run output ending on "Result: PASS. The files and the page meet the Stage 1 criteria." (highlighting P1–P6 PASS), followed by the verified 28-record SHA-256 hash-chained audit log check.

Narration: "Finally, here's the Open Agentic Web Stage 1 conformance check against voicetrip.tech—P1 through P6 all green, Result: PASS—backed by our verified hash-chained release audit log. Real code, live in production, zero demos. Thanks for watching."
