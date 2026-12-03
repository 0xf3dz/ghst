# Ghst

A local desktop assistant for meetings and thesis-defense questions. Ghst transcribes audio and answers questions with your PDF references and Markdown instructions.

![Ghst with the Answer assistant and Live transcript panels](site/assets/ghst-app.png)

The app icon uses an enlarged white ghost on a solid black background, derived from the [supplied ghost animation](https://x.com/stackedlol/status/2112710842865041666). The main app screen does not display the logo. Icon assets reside in `public/assets/ghst-logo.png` and `desktop/ghst.icns`.

## Features

- System audio capture for a Zoom call through the desktop app.
- Microphone or virtual loopback input as a second audio source.
- Speech transcription through the OpenAI API or a local whisper.cpp server.
- Live OpenAI streaming that writes partial words while you speak.
- Answers through omp accounts, the OpenAI API, DeepSeek API, Ollama, or an experimental custom HTTP connection.
- Local PDF text extraction and complete prepared reference text for every answer connection.
- A local reference library for the saved conversation.
- Answers that cite the reference filename and verified PDF page.
- Full Markdown skill instructions in each answer request.
- Streamed answers, manual questions, and optional automatic answers after speech segments.
- Saved transcripts and questions for later discussion.
- A compact view and a translucent desktop window that stays on top.
- Two main panels, with Settings beside the answer model menu.
- A single-row question field, with reference files and a `+` upload button below it.
- Automatic Python 3 solutions from a selected display, with a separate code display and saved solution history.

The interface follows the reference-library, transcript, and answer workflow of [Natively](https://github.com/Natively-AI-assistant/natively-cluely-ai-assistant). This application contains an independent implementation. It does not include Natively code, branding, or a hidden window.

## Requirements

- Node.js 22.12 or later.
- An answer connection. Use an installed `omp` with a supported account, an OpenAI API key, a DeepSeek API key, or an Ollama server.
- A transcription connection. Use an OpenAI API key with API credit or a local whisper.cpp server.
- macOS 14.2 or later for native system audio capture. Windows supports Electron loopback capture. Linux requires a virtual loopback or monitor input.
- Xcode Command Line Tools with the macOS 15 SDK or later to build the Zoom audio helper. The packaged app includes this helper.
- macOS 13 or later, two separate displays, and a vision-capable answer connection for Screen coding.
- A searchable thesis PDF. Image-only PDFs require optical character recognition (OCR) before upload.

The default answer connection uses your ChatGPT plan's Codex allowance through `omp`. If the subscription fails, Ghst reports the failure. It does not repeat a persistent agent action through another provider. A usage limit or a retry delay longer than 15 seconds stops the answer and shows the reason, because the runtime would otherwise wait hours. Select another answer connection in Settings. OpenAI transcription and direct API answers incur API charges.

DeepSeek API answers use a separate key and model. In Settings, select `DeepSeek API`, enter your DeepSeek key, and choose `deepseek-flash` or `deepseek-v4-pro`. Use it as a fallback answer connection when your OpenAI usage is exhausted.

## Start the application

Run these commands in this directory:

```sh
npm install
npm run desktop
```

The first command installs the application dependencies. The desktop command downloads the native Electron runtime if necessary. It starts a server on a random loopback port and opens the application window.

On macOS, the source-launch script adds capture descriptions to this project's installed Electron bundle. It does not modify your terminal or system applications. macOS can attribute source-launch audio permissions to your terminal or editor. For a separate application identity, use the standalone app below.

Do not run two application instances with the same data directory. Each instance maintains its own copy of the saved state.

## Create a standalone macOS app

Run:

```sh
npm run package:mac
```

On Apple Silicon, open this application from Finder:

```text
dist/Ghst-darwin-arm64/Ghst.app
```

On an Intel host, the output directory ends with `darwin-x64`. The build uses the host architecture. This local app has no Developer ID signature or notarization. Do not use this command to prepare a public release.

To move the macOS window, drag anywhere in the native title bar outside the window buttons.
The native title bar stays separate from the page, including after audio capture stops.
The workspace controls remain clickable.

## Configure the application

1. In your terminal, run `omp login openai-codex` and complete the browser sign-in.
2. Open Settings with the gear button beside the answer model menu.
3. Select `ChatGPT — OpenAI subscription through omp` and select `Check connection`.
4. Select `OpenAI API` as the transcription provider and enter your API key.
5. Select the `gpt-live-transcribe` model. This model writes words while you speak. If necessary, enter a language code such as `en` or `pt`.
6. Save the settings.
7. Select `+` below the question field and attach your PDFs.
8. Attach your Markdown instruction files.
9. Wait for `References ready`, then select an audio source.
10. Select `Listen` below `Live transcript`.

For another answer connection or local transcription, use the connection instructions below. Answers and transcription use separate provider settings.

The `skills/` directory includes two optional files:

| File                        | Purpose                                                                   |
| --------------------------- | ------------------------------------------------------------------------- |
| `defense-answers.md`        | Concise answers, research decisions, limitations, and follow-up questions |
| `evidence-and-citations.md` | Source citations, numerical accuracy, and unsupported claims              |

The application applies each attached Markdown file as instructions. Attach only files that you trust. To replace a reference, remove its old copy and attach the new file.

Each app launch clears the active transcript and answer history and starts a fresh agent conversation.
Ghst keeps your settings, API keys, attached reference files, and screen solutions.
Earlier agent workspaces remain on disk, but Ghst does not resume their conversations after a restart.
The interface has no session tabs or session management controls.

### Prepared interview references

Attach your resume PDF and job description PDF, plus a trusted Markdown file with your interview instructions.
Ghst extracts PDF text once during upload and prepares the complete reference text before it reports `References ready`.
Markdown files supply instructions; PDF text supplies evidence.
No model request, summary, embeddings, or vector database is necessary for this preparation.

Each answer receives the complete prepared PDF text, with original filenames and page numbers.
The agent does not need to read files before each answer.
Ghst keeps this reference context separate from recent conversation history and supplies it again after native compaction.
For direct connections, the unchanged reference text precedes conversation history, which permits provider prompt caching where available.
Caching depends on the provider and model; Ghst does not guarantee a cache hit.

Listen and manual questions remain unavailable while Ghst prepares a reference change.
Queued automatic answers wait until preparation ends.
Remove an old document before you attach its replacement.
Ghst updates the prepared reference set after each successful upload or removal and restores it on app launch.
Removal changes future reference context; earlier answers remain in conversation history until you quit.

Complete reference text uses the selected model's input capacity.
Choose a model that supports the combined references and conversation.
Ghst does not silently shorten PDF evidence to fit a model.

### Log folder

Ghst appends records to the `log/` folder in this repository.
The packaged app uses the same folder while it stays under `dist/`.
Set `GHST_LOG_DIR` to use another folder.
Outside the repository, Ghst uses `~/.thesis-assistant/logs`.

| File or folder | Records |
| --- | --- |
| `requests.jsonl` | Questions, complete model input, actual direct-provider request bodies and endpoints, and agent commands |
| `responses.jsonl` | Raw direct-provider response chunks, complete answer text, usage, errors, and partial or cancelled responses |
| `transcript.jsonl` | Transcript segments, submitted questions, audio metadata, and speech-stream failures |
| `events.jsonl` | Application events, browser errors, settings changes, document changes, and conversation snapshots before each launch reset |
| `artifacts/` | Captured PCM audio, uploaded WAV audio, reference uploads, and screen JPEG input |
| `omp/<runtime ID>/` | Actual provider input, response metadata, complete native agent events, and native conversation history |

Each JSON record has a timestamp and a `runId`.
Related requests and responses share an ID.
Realtime audio records identify the stream and byte offsets.
PCM files contain 24 kHz, mono, signed 16-bit little-endian audio.
WAV files keep their original format.

The native omp response hook supplies HTTP metadata, not raw response bytes.
Ghst records complete native message events and history separately.
The records identify their source layer.

Keep the log folder private. It contains interview text and captured audio.
Ghst removes configured API keys and recognized authentication fields from JSON records.
The folder uses mode `0700`; files use mode `0600`.
Git ignores `log/`, and the application package excludes it.

The files remain after a launch clears the active conversation.
Ghst does not rotate or automatically delete them.
Complete reference text repeats in model requests, so disk use increases with each answer.
If a write fails, Ghst reports the failure on standard error and continues the answer.
The test suite uses temporary log folders.


## Screen coding on macOS

Screen coding uses the selected answer connection. A vision-capable model is required for each connection:

| Answer connection | Screen coding model |
| --- | --- |
| DeepSeek API | `deepseek-flash` (uses your DeepSeek key) |
| OpenAI API | The selected OpenAI answer model, such as `gpt-4.1` |
| ChatGPT, Claude, Gemini, or Groq through omp | The selected image-capable subscription model |

The feature always produces Python 3 code. Select the connection in Conversation settings; no separate key is needed.

### Initial setup

Keep private windows off the capture display. Ghst sends selected images of that entire display to your model provider.

1. In Conversation settings, select your answer connection. For screen coding, use a vision-capable connection: DeepSeek API, OpenAI API, or an image-capable omp subscription.
2. Open `Screen coding` and select `Setup`.
3. Set `Capture display` to the display with the problem.
4. Set `Code display` to the other display.
5. Enable `Start automatically on launch`.
6. Select `Save` to save the displays and start capture.
7. Grant macOS Screen & System Audio Recording permission if requested.
8. If macOS requires a restart, quit and reopen Ghst.

On later launches, Ghst moves its window to the saved code display and starts capture automatically.
It does not request approval for each problem.
Show the complete problem, its constraints, examples, and required interface on the capture display.
Ghst does not scroll the source or collect requirements from hidden pages.

### Capture and solutions

The native ScreenCaptureKit video stream supplies up to one frame per second.
Ghst sends selected JPEG frames to the model, rather than a continuous video feed.
Frames preserve their aspect ratio within 3840 × 2160 pixels and a 6 MiB image limit.
Local text recognition and image comparison detect changes before model analysis.

The status bar shows the current screen coding state:

| Status message | Meaning |
| --- | --- |
| `Waiting for a stable problem…` | Idle. No request is sent yet. The screen is still changing or settling. |
| `Reading problem…` | A stable frame is being sent, and the model is reading it. |
| `Waiting for a readable problem…` | The model returned `complete:false`. It found the frame unreadable, incomplete, or non-coding. |
| `Watching` | The problem is solved, or a saved solution is reused. |

The model reads the full-resolution frame. Ghst does not downscale the image before the model.
Zooming out to show the complete problem can make the text too small to read.
The model then returns `complete:false`, which shows `Waiting for a readable problem…`.
Ghst re-checks a fresh frame every 30 seconds while that message shows.

The model recognizes a complete problem before it generates code.
Solutions use Python that suits a technical interview and the problem constraints.
Required function and class interfaces remain unchanged.
Imports are prohibited, including imports from the Python standard library.
Built-ins such as `sum`, `min`, `max`, and `sorted` are available.
Comprehensions, generator expressions, helper functions, and recursion are permitted when appropriate.
Ghst checks Python syntax and rejects imports and dynamic code execution before it saves a solution.

Problem identity excludes mutable editor code and timers.
Ghst reuses a saved solution only when it follows the current solution style.
Each new solution appears automatically in the code view.
Select a history entry to read an earlier solution, or select `Latest` for the current solution.
The code font adjusts from 10 to 14 pixels when you resize the window.
Long lines wrap without a horizontal scrollbar.
Long solutions and test reports have separate vertical scrollbars.
Each saved conversation retains up to 100 screen solutions.
Earlier-style solutions remain on disk but do not appear in the current history.
Ghst replaces each earlier-style solution when it recognizes that problem again.

The screen worker has no file, execution, or browser tools.
It does not use your reference documents, Markdown skills, or thesis conversation.
Ghst does not enter, paste, or submit generated code in the assessment.

Ghst writes a screen coding debug log to `screen.log.jsonl` in the data directory.
Each line is one JSON object for an analyzed frame: the model and connection, the recognition and solution results, test counts, timing, and any error.
The log rotates when it exceeds 4 MiB, keeping the most recent entries.
A log write never fails a screen request.

### Executed cases

The model supplies five to eight distinct, representative cases for each solution.
Ghst executes each case in a separate Python 3.11 WebAssembly interpreter before it saves the solution.
The test panel shows every case with its input, expected output, actual output, and result.
Results include passes, failures, errors, and timeouts.
These cases are not exhaustive.
The model supplies the expected outputs, not an external judge.
Function results use exact comparison after JSON conversion.
Standard-input problems use exact text comparison, including whitespace.

The runtime supports functions, class methods, and standard-input programs.
Fixtures can construct linked lists or trees.
The runtime supplies common Python type annotations, such as `List` and `Optional`, without imports in the solution.
It converts JSON-compatible results, tuples, linked lists, and binary trees for comparison.
Unsupported results produce an explicit error.

The app includes the Python runtime and does not require a host Python installation.
The interpreter uses a virtual filesystem without access to host files, host environment variables, or the network.
Each case has a 256 MiB WebAssembly memory limit.
Combined standard output and error output have a 32 KiB limit.
Execution has a three-second limit after a separate 15-second startup limit.
Cancellation terminates the active interpreter.

### Stop and privacy

Select `Stop / off` to stop capture and disable automatic capture on the next launch.
Use `Setup` to enable it again.
If a saved display disconnects, capture stops without selecting another display.
Authentication, model access, and macOS capture permission must remain available.

Ghst keeps captured images and local recognition text in memory.
It saves solution code and recognized problem metadata with the conversation, but does not save captured images.
It also saves the test inputs, expected outputs, actual outputs, and results.
Your model provider's data policies apply to transmitted images.
The desktop profile stores the display preferences in `screen-settings.json`.

Capture uses ScreenCaptureKit without screenshot keyboard shortcuts.
A live check captured the same display concurrently with Chrome screen sharing.
This mechanism does not guarantee that another application cannot detect screen capture.


## ChatGPT connection through omp

Ghst calls your installed `omp` in non-interactive mode. It selects only the `openai-codex` provider for subscription answers. This provider uses your ChatGPT sign-in. It differs from the `openai` API provider. You do not need the Codex CLI for this connection.

Run `omp login openai-codex` in your terminal to connect your account. Ghst does not copy your authentication tokens into its state or expose them to the interface. Your ChatGPT plan must include Codex access. The plan's rate limits and account policies apply.

`Check connection` checks installed model availability and stored OAuth account metadata. It does not make a paid model request or prove that the current quota permits a new answer. The first answer verifies online access.

The settings panel separates answers from transcription. Local Whisper transcription does not require an API key.

Ghst runs one omp agent for the current conversation.
The host supplies complete prepared PDF evidence and Markdown instructions before every answer.
The native conversation continues across questions until you quit; a new launch starts a fresh conversation.
The isolated workspace retains reference files for optional inspection and a `files/` directory for work files.
The application does not open a second interactive omp window.

All answer connections receive the complete prepared PDF text, including OpenAI API, DeepSeek API, Ollama, and custom connections.
Direct connections do not need file tools to use these references.

Ghst disables ambient context files, LSP, prewalk, memory, and automatic model fallback inside the runtime.

### Automatic conversation management

Questions and automatic transcript answers use the same saved conversation and reference files. The native runtime starts when you submit a question.

Ghst enables native automatic compaction, including maintenance during a turn. It prefers Snapcompact, then tries the native fallback methods when necessary. Snapcompact requires an image-capable model. The runtime decides when the conversation needs compaction; it does not compact after every transcript.

You do not need manual compaction or tool controls.
The host restores the complete current reference text for every turn, independent of earlier file reads or compaction.
Optional reference reads stay inside the session workspace and do not require approval.
File changes and unexpected interactive requests still require your response.
`Cancel answer` stops the current turn and retains the saved conversation.

Ghst does not permit model tools to access files outside the session workspace. Execution, subagent, and browser tools remain unavailable. Old saved trusted-mode preferences do not enable unrestricted access.


### Other connections

Select Claude or Gemini to use the corresponding omp account. Run `omp login anthropic` or `omp login google-gemini-cli`, then enter an exact model ID from `omp models`. Provider access policies apply. Groq uses credentials, not a ChatGPT-style subscription.

For local answers, start Ollama and install a model with `ollama pull <model>`. Select Ollama and enter that model name.

For local transcription, start a whisper.cpp HTTP server with your weights, for example `whisper-server -m /path/to/ggml-base.en.bin --port 8080`. Select Local Whisper and enter its URL. The server loads the weights; Ghst sends complete WAV segments to `/inference`. Ollama does not supply speech transcription.

The experimental custom connection accepts an inline cURL POST template for an OpenAI-compatible endpoint. Use `{{model}}` and `{{messages}}` as complete JSON values. Ghst interprets supported HTTP options without a shell. File reads, command substitutions, and additional commands are prohibited.

The transcription key stays masked until you select the eye button. Edit the field to replace the key. Settings retrieves the key only when you open the dialog.

The default model is `openai-codex/gpt-6-sol`, available in the installed omp model list. To select another model, use its exact ID from `omp models openai-codex`.

Ghst starts each session runtime in that session's workspace directory. It excludes inherited API credentials and disables fallback inside omp. omp still adds its generated workstation and project information to the system prompt.

Each queued question retains its answer connection. If you change that connection before the request starts, Ghst rejects the question. Send the question again with the selected connection.

The installed omp executable remains an external dependency. Install or update omp through your normal installation method. The packaged Ghst app does not bundle or replace omp. Select `Check connection` after you sign in or update omp.

If a subscription answer fails, Ghst shows the error without a second provider request. To use the OpenAI API, select that connection in Settings and supply an API key.

## Capture Zoom audio

### Zoom output only on macOS

1. Open the Zoom desktop app and join the call with computer audio.
2. Select `Zoom output only` in Ghst.
3. Select `Listen`.
4. Grant Screen & System Audio Recording permission to Ghst when macOS requests it.
5. If macOS requires a restart, quit and reopen Ghst.
6. Play remote speech through Zoom and check the input meter and transcript.

This mode selects only Zoom application processes through ScreenCaptureKit. It does not open the local microphone or capture other applications. It stops with an error if Zoom is unavailable. It does not switch to microphone or all-system capture.

Remote participants can return your voice as an echo in Zoom output. Use headphones and Zoom echo cancellation to reduce that echo. Application selection cannot remove a voice that is already part of remote audio.

### All system audio

Select `All system audio` only when you want audio from all applications. This separate mode uses Electron loopback capture. Other applications and microphone monitoring can enter its transcript.

### Microphone or virtual loopback input

1. Select `Microphone / audio device`.
2. Select the input device.
3. Select `Listen`.
4. Grant microphone permission when requested.

A microphone does not directly capture remote Zoom participants. For direct call audio, select a virtual loopback input and route Zoom output to that device. Configure an additional output if you also need to hear the call.

### Browser mode

Run:

```sh
npm start
```

Open `http://127.0.0.1:3210`. A browser can capture only the audio sources that its share dialog supports. For Zoom in a browser, select the Zoom tab and enable audio. The `Zoom output only` mode requires the macOS desktop app. Otherwise, route only Zoom output to a dedicated virtual audio input.

## Answer questions

- Type a question and select the arrow button.
- Use Command+Enter on macOS, or Control+Enter on other systems, to send it.
- Select `Answer this` below a transcript entry to answer that entry.
- Select `Use latest` to edit the latest transcript before you send it.
- Enable `Auto-answer` to answer each complete speech segment from the selected source.
- Read the citation in an answer, such as `(Thesis.pdf, p. 5)`, to check the source page in your PDF.
- Select an answer model beside the Answer assistant title. API choices use API credits.
- Ask follow-up questions before you quit. A new app launch clears the transcript and answers.

Auto-answer is off by default. It processes speech segments, not speaker identities or confirmed jury questions. Pauses can divide a question into multiple segments. All speech from the selected source counts. For more control, keep auto-answer off and edit the question before you send it.

The audio processor detects speech energy and waits approximately 1.15 seconds after a pause. It also divides continuous speech at approximately 22 seconds. For OpenAI transcription, the processor resamples each packet to 24 kHz mono PCM16 and streams it over a local WebSocket while you speak. The `gpt-live-transcribe` model writes partial words into the transcript area before the segment ends. A commit closes the segment, and the completed text enters Live transcript. Local Whisper keeps the complete WAV path. The application stops capture if the stream cannot keep up and reports the problem.

The Conversation view contains the Answer assistant and Live transcript panels. Settings sits to the right of the answer model menu.

Open Settings to use `Keep window on top` or `Compact view`. These controls apply immediately without `Save settings`. The pin button requires desktop mode.

The compact view keeps the audio controls accessible. The one-row question field has a control row below it. The `+` button and reference label share that row with the shortcut and send button. Attached files appear below the controls.

The question field is 36 pixels high. The attachment and send buttons are each 32 pixels square, with the reference label vertically centered between them.

The desktop window uses 92% opacity by default. Change the opacity in Settings from 50% to 100%. Reference file names retain their complete name in a hover label. Select an inline citation to read the source.

### Custom process label

1. Open Settings in the desktop app.
2. Enter a custom name in `Disguise`.
3. Select the eye button to enable the custom name.
4. Select `Save settings`.

The app saves the name across restarts. Disable the eye button and save to restore `Ghst`. The control changes the app name, window title, and main process label. Operating-system tools can retain the executable name. Renderer and helper processes retain their original names. Browser mode does not support this control.


## Reference limits

| Item                    | Limit or behavior                                               |
| ----------------------- | --------------------------------------------------------------- |
| PDF upload              | 100 MiB per file; eight files per request                       |
| PDF extraction          | 10,000 pages and 50 million extracted characters per file       |
| PDF evidence            | Complete extracted text in every answer context; no silent truncation |
| Markdown skill          | 32,000 characters per file; 64,000 characters across all skills |
| Audio stream            | 24 kHz mono PCM16; three concurrent streams; local Whisper WAV at most 24 MiB and 120 seconds |
| API and local answer history | Up to twelve previous messages within 24,000 characters for OpenAI API, Ollama, and custom requests |
| Transcript context      | Most recent 12,000 characters                                   |
| Conversation            | One active conversation; transcript and answers clear on app launch |

Ghst extracts PDF text page by page and prepares a cached reference section for the conversation.
Each answer receives the complete text with its original filename and physical PDF page number.
The original PDF stays on your device; the selected answer provider receives its extracted text.
Image-only PDFs require local optical character recognition before upload.

The application does not use embeddings or a vector database.
Preparation occurs after upload, removal, and app launch, rather than through repeated model file reads.

Extraction can lose image-only content, equations rendered as images, and text in charts. Read the cited page before you repeat a claim.

Check each answer against the thesis. Page numbers refer to the physical PDF page, which can differ from the printed page label.

## Local data and privacy

The default data directory is `~/.thesis-assistant`. Set `THESIS_DATA_DIR` before launch to use another directory. The directory contains the saved state, reference originals, extracted text, and temporary uploads.

The server listens on `127.0.0.1` only. It rejects cross-origin requests and unrecognized host headers. It does not return the saved API key through the state endpoint.

The saved API key resides in `state.json`. The application restricts the directory to mode `0700` and saved files to `0600`. The key is not encrypted at rest.

Do not share or commit this directory. Other processes under your user account can read it.

Use `OPENAI_API_KEY` if you do not want the app to save a key. A saved key takes precedence over the environment key.

The application sends data to the selected connections:

| Connection | Data sent |
| ---------- | --------- |
| OpenAI transcription or the configured Whisper endpoint | Live PCM speech frames, segment commits, and transcription options |
| Selected answer provider or endpoint | Your question, recent transcript context, conversation history, complete extracted PDF text, and attached Markdown instructions |

Ollama and Whisper process data locally only when you configure services on your device. A remote service receives the data sent to its URL.

The application does not upload the original PDF to an OpenAI file store. It deletes temporary WAV files after each local transcription request. It saves transcripts and answers in the local data directory.

An empty API-key field preserves the saved key. To remove it, quit Ghst and clear the `apiKey` value in `state.json`. This does not remove `OPENAI_API_KEY` from your environment.

Quit the application before you back up or remove its data directory.

## Verification

Run the regression suite:

```sh
npm test
```

The suite covers PDF upload, extraction limits, per-session reference isolation, reference removal, and complete prepared context across restart.
Direct-provider checks verify full PDF evidence in OpenAI, DeepSeek, Ollama, and custom requests.
Native-agent checks verify reference updates across turns, replacement, removal, and compaction lifecycle events.
Speech checks cover stream setup and refusal, plus complete WAV validation.
Logging checks cover per-stream JSON Lines order, file modes, secret redaction, write-failure isolation, and the recorded question, request, response, and transcript of a real server answer.
The agent checks cover isolated tool ownership, redirected session directories, RPC frame limits, dialog responses, persistent history, and reference synchronization. They also cover automatic maintenance, consecutive transcript answers, and separate native sessions. Subscription checks cover provider separation, incomplete streams, cancellation, timeouts, and process cleanup.

Local integration checks exercised a generated 180-page PDF, reference persistence after restart, Markdown export, protected key storage, and cross-origin rejection. Browser checks exercised streamed answers, automatic answers, a synthetic audio input through the AudioWorklet/WAV path, and the pending-transcript session guard. These checks used a local OpenAI protocol fixture, not real model inference.

The standalone macOS app also launched successfully. Its compact resize and always-on-top controls worked. A live Zoom call still requires an API key for transcription and operating-system capture permission.

A live omp check answered from an attached test PDF through `openai-codex/gpt-6-sol`. No saved or environment API key was present for that answer. The local API fixture recorded no API answer request. The separate transcription check used a local fixture, not real transcription.

Browser checks verified the selected-model check and saved settings for each provider. The rebuilt macOS app opened with ChatGPT through omp as its default answer connection and detected the configured sign-in.

Persistent-agent failure checks cover quota errors, cancellation, client disconnects, and saved answer history without automatic provider replay. A quota retry now stops the answer within seconds and reports the limit.

A real API request with attached Markdown instructions produced an answer without an irrelevant evidence-gap sentence. That request used the earlier passage-retrieval path and predates the agent-only reference change. The native Zoom helper compiled and its missing-Zoom error path stopped without microphone capture. A live Zoom capture remains unverified.

The 31/10 browser check verified the tab-free interface, equal-size audio controls, centered upload symbol, reference upload, and consecutive transcript answers. It used a local answer fixture, not real model inference. Session creation, rename, deletion, and archived-conversation requests returned 404.

An installed-runtime check confirmed automatic compaction and separate native session identities without a model prompt. The generated configuration preferred Snapcompact. This check did not trigger real compaction or model inference.

Native Electron checks verified compact audio controls at 520 pixels without horizontal overflow. The Settings form changed the main process label, app name, and window title. The custom name survived a restart. Disabling disguise restored `Ghst`. A control-character name failed without a change to the saved name.

A browser check streamed microphone audio to the local stream endpoint and stored the completed transcript. The partial text appeared before the segment ended. Start and stop left no console errors. That check used a local realtime fixture, not real model inference. The regression suite passed all 97 tests.

## Landing page

The static landing page resides in `site/`. It includes an app screenshot, links to the GitHub repository, and the application’s dark, purple, and green palette. It requires no build step. The header and the favicon use `site/assets/ghst-logo.png`, a white transparent copy of the app icon.

### Local preview

From the repository root, run:

```sh
python3 -m http.server 18765 --bind 127.0.0.1 --directory site
```

Open `http://127.0.0.1:18765`. Stop the preview with Control+C. Python 3 is necessary only for this preview command.

### Deployment

1. Configure a static host with `site/` as its document root.
2. Add `ghst.f3dz.sh` as a custom domain on the host.
3. Add the DNS record that the host supplies.
4. Enable HTTPS and check the domain.

You need access to the static host and the DNS configuration for `f3dz.sh`. The repository does not configure these services.

Publish only `site/`. Do not expose the local application server or the data directory on the public host.

The primary page action links to GitHub. The repository does not include a signed application download for public distribution.

