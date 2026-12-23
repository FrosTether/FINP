# TrackSend

A standalone local mixer for tracksend.finux.tech. Press Play for the original 24-second demo “Frost is Not Pare” or select a file for either deck. Both start at zero. Release Blend to update playback. A fully muted deck does not extend the export. The optional tone layer follows FINP’s EchoReso timing on both channels.

The browser decodes mono or stereo files up to 64 MB and five minutes each. Long recordings need substantial memory. Save WAV writes 44.1 kHz stereo PCM. Share uses the system file picker for sharing when available and otherwise downloads a copy. The Worker only serves static assets.

From this directory with Node 20 or newer, run `node test.mjs` and `node build.mjs`. Run `node browser.cjs` with Playwright and Chromium installed. Optionally set CHROMIUM_PATH to the browser executable. The browser test serves the generated module locally through request interception.

Deploy worker.generated.mjs as the entry module for the tracksend Worker with no bindings. The original FINP page is separate.
