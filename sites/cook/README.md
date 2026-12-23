# Cook Free

Sample kitchen handoff for cook.finux.tech. Tickets stay in the browser tab. Reloading resets the demo. Nothing is sent to a restaurant.

## Run locally

```bash
cd sites/cook
python3 -m http.server 4173
```

Open http://127.0.0.1:4173

## What the page does

- Build a counter ticket from Classic burger, Fries, and Iced tea.
- Send it to the kitchen, or load sample ticket 7.
- Advance each ticket: New → Preparing → Ready → Completed.
- Ask FrostWAIV about sending, finishing, or resetting a sample ticket.

The prior Cook Free source was not in this repository. This folder is a redesign of the live demo's behavior, styled to sit with TrackSend and finux.tech.
