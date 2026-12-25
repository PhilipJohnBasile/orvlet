# Voice avatar (row 1629)

Status: built 2026-10-20 (2D face); VRM 3D character from disk 2026-10-24. Extends `specs/voice-conversation.md`, "Panel".

## Goal

During a voice conversation the user can show an on-device avatar in place of the panel's state
icon: a face that moves its mouth with Orvlet's synthesized speech, changes expression per spoken
sentence and rests when speech ends, on barge-in and on Stop. Turning it off leaves voice mode
exactly as before. The face is original art drawn in SVG and bundled with the app; nothing is
downloaded, no avatar service is contacted and no asset is fetched.

## Panel

- The voice panel has an **Avatar** / **Hide avatar** button (`data-testid="voice-avatar-toggle"`,
  `aria-pressed`). On, the face (`data-testid="voice-avatar"`, 64 px) replaces the state icon; the
  status line, captions, route line, camera control and Stop are unchanged. The panel carries
  `data-voice-avatar="on|off"`.
- The choice is a per-window preference kept in the window's local storage (`orvlet.voiceAvatar`),
  off by default; when storage is unavailable it lasts until the window closes.
- The face is `role="img"` with a label ("Avatar speaking, happy" / "Avatar idle"); it is decorative
  beside the panel's own `role="status"` line, which still announces every phase.

## Data flow

- `useVoiceConversation` owns one avatar feed (`packages/ui/src/lib/voiceAvatarSource.ts`); the
  avatar only reads it (`useSyncExternalStore`). The feed is filled by the reply speech queue, so
  replies, approval prompts and background-job announcements all drive it.
- The speech backend is wrapped (`feedAvatarFromSpeech`): each sentence starts with its expression;
  the backend's `stop` (barge-in, Stop, the end of the mode) idles the avatar at once; the queue's
  idle callback idles it after the last sentence.
- With an Orvlet Engine voice (`readAloudEngineVoice` or the neural voice), the engine renders each
  sentence to WAV (`synthesizeEngineSpeech`). The player factory (`avatarAudioPlayerFactory`) decodes
  that WAV into a mouth track before playback and, when the audio element starts playing, hands the
  avatar the element's `currentTime` as the clock. The mouth therefore follows the audio that is
  actually played. `createAudioElementPlayer` gained an optional `onPlay(element)` hook for this.
- With a system voice (`speechSynthesis`) there is no audio to analyse: the avatar shows a still
  speaking mouth (`data-avatar-drive="none"`) and is not described as lip-synced.

## Mouth (`packages/ui/src/lib/voiceAvatarMouth.ts`, pure)

- `decodeWav`: RIFF WAV, 16/24/32-bit integer PCM or 32-bit float (also WAVE_FORMAT_EXTENSIBLE),
  channels averaged; anything else gives no track.
- `mouthTrack`: 20 ms frames. Openness is the frame's RMS against the sentence's 95th-percentile RMS
  (silence below 8 %). Shape: **wide** when the frame is noisy or bright (zero-crossing rate ≥ 0.2 or
  difference-energy ratio ≥ 0.15: s, sh, f), **round** when dark (ratio ≤ 0.004: oo, oh), otherwise
  **open**; a silence of at most 120 ms between sounds is **closed** (m, b, p), longer or leading and
  trailing silence is **rest**. An opening closes over two frames rather than snapping shut. The
  thresholds were calibrated on macOS system voices. This is an audio-driven approximation of
  visemes, not a phoneme alignment.

## Expressions (`packages/ui/src/lib/voiceAvatarExpression.ts`, pure)

- Labels: `neutral`, `happy`, `concerned`, `surprised`, `thinking`.
- A sentence that begins with a label in square brackets (`[happy] All tests passed.`) uses it
  (`data-avatar-expression-source="model"`); the label is removed before the sentence is spoken.
  Orvlet does not add an instruction asking the model to write labels.
- Otherwise text cues choose (`"text"`): words of failure or apology → concerned; an exclamation with
  wow/oh/unexpected → surprised; words of success → happy; a question → thinking; else neutral.

## Face (`VoiceAvatar.tsx`, `voiceAvatarPose.ts`)

- An original SVG face drawn with theme tokens (surface, border, foreground, primary): head, ears,
  brows per expression, eyes (wider when surprised, narrower when happy), cheeks when happy and the
  mouth per shape and openness.
- Idle: resting mouth, occasional blink. Speaking with audio: the mouth of the track frame at the
  playback clock, a slight head sway and blinks, updated every animation frame. While the next
  sentence's audio is still being rendered the mouth rests.
- Reduced motion (the OS setting or Orvlet's `data-reduce-motion="reduce"`): no animation loop, no
  blink or sway; while speaking the mouth holds one open shape (`data-avatar-motion="reduced"`).
- Test attributes: `data-avatar-phase`, `-expression`, `-expression-source`, `-mouth`, `-open`,
  `-drive` (`audio|pending|none`), `-sentence`, `-motion`, `-gesture`, `-tilt`, `-bob`.

## Gestures (`avatarGesture`, pure)

Each spoken sentence opens with the gesture of its expression, timed from the moment its voice starts
(the feed records `startedAt` when the engine audio starts playing, or when the sentence starts for a
voice without audio, on the same `performance.now()` clock the face animates with):

| Expression | Gesture | Movement |
| --- | --- | --- |
| happy | `nod` | three nods (down 3 face units and back every 0.4 s) over 1.2 s |
| concerned | `shake` | a side-to-side shake of ±5° every 0.5 s that fades out over 1 s |
| thinking | `tilt` | the head eases into a 7° tilt over 0.4 s and holds it for the whole sentence |
| surprised | `lift` | the head lifts 4 units and settles back over 0.6 s |
| neutral | `sway` | no opening gesture |

After the opening gesture the head sways (±2°) and, when the mouth follows real audio, bobs with a
small beat proportional to the mouth's openness (loud syllables dip the head by up to 1.2 units).
Idle (the end of the reply, barge-in, Stop) and reduced motion stop every gesture at once
(`data-avatar-gesture="none"`, no tilt or offset). The gesture is decorative: it does not change what
is spoken or announced.

## VRM 3D character from disk (2026-10-24)

The user can replace the bundled face with their own VRM character (`.vrm`, VRM 0.x or 1.0, the
glTF 2.0 binary avatar format). Nothing is downloaded and no avatar service is contacted.

- **Choosing.** With the avatar on, the panel shows **Choose 3D character** (`data-testid=
  "voice-avatar-vrm-choose"`). It calls `IPlatformService.chooseVoiceAvatarCharacter()`; Main shows
  the system open dialog (filter `vrm`). Main owns the file: it reads at most 64 MiB, checks the GLB
  header (magic `glTF`, version 2, declared length equal to the file length, a first JSON chunk) and
  that the JSON declares `VRMC_vrm` (1.0) or `VRM` (0.x) in `extensionsUsed` with a humanoid and
  meta. It then copies the file atomically to `<userData>/voice-avatar/character.vrm` and writes
  `character.json` (`{ fileName, bytes, sha256, vrmVersion, title, authors, licence, chosenAt }`;
  title, authors and licence come from the file's own VRM meta, or are null). A refused file leaves an
  earlier character unchanged, and the refusal is shown as an English line in the panel
  (`data-testid="voice-avatar-vrm-message"`). Cancelling changes nothing.
- **Reading.** `getVoiceAvatarCharacter()` returns that metadata or null. `readVoiceAvatarCharacter()`
  returns the copied file's bytes after Main re-checks their SHA-256 against the metadata (a mismatch
  returns null and is logged without the path). **Use face** (`voice-avatar-vrm-remove`) calls
  `removeVoiceAvatarCharacter()`, which deletes only those two files. The renderer never receives a
  filesystem path and never reads files itself.
- **Rendering.** `VoiceAvatarVrm.tsx` loads `three` and `@pixiv/three-vrm` lazily, only when a
  character is present. It parses the bytes with `GLTFLoader.parse` and `VRMLoaderPlugin` and draws
  them into a 128 px canvas (`data-testid="voice-avatar-vrm"`) with a fixed head-and-shoulders camera
  and a WebGL renderer. If WebGL or parsing fails, the panel shows the 2D face and the message "This
  3D character could not be shown; showing the face instead."
- **Driving.** The character reads the same pose as the face (`avatarPose`, from the same feed). The
  pure mapping `vrmAvatarFrame(pose)` (`packages/ui/src/lib/voiceAvatarVrm.ts`) turns that pose into:
  - Mouth visemes (`aa` open, `ih` wide, `ou` round, scaled by openness, with all of them 0 for rest
    and closed). This is the same audio-driven lip-sync as the face.
  - One emotion preset per sentence: `happy`, `sad` for concerned, `surprised`, `relaxed` for
    thinking, `neutral`.
  - `blink`.
  - Head and neck rotation from the gesture's tilt and bob: nod and beat pitch the head, shake and
    tilt roll it.

  Idle, barge-in and Stop give rest, neutral and no head movement, the same as the face. Reduced
  motion shows one still open shape while speaking, with no blink or head movement. The canvas
  carries the same `data-avatar-*` attributes as the face, plus `data-avatar-vrm="loaded|failed"`
  and `data-vrm-expression-*` weights for tests.
- Licences of the libraries: `three` (MIT) and `@pixiv/three-vrm` (MIT), recorded in the
  receipt. The character's own licence is the user's responsibility. Orvlet shows the licence string
  from the file's meta next to its title and does not interpret it.

## Not built

- Hand or body gestures (only the head and neck move); 2D face files from disk.
- Phoneme-accurate visemes (no aligner runs); a model instruction to choose labels.

## Verification

- `packages/ui/test/voiceAvatar.row1629.test.tsx`: WAV decoding; the mouth track on synthetic sound
  and on a real `say` rendering (opens with the words, rests in pauses, uses open, wide and round,
  openness ordered by loudness); expressions; the feed through the real speech queue (label removed
  before speaking, expression change between sentences, idle on stop, still mouth for a system voice,
  no blink or sway with reduced motion); the gestures per expression, the beat and their stop on idle;
  the rendered face and the panel toggle.
- Real app: `tests/fixtures/voice-avatar-real-app.row1629.mjs` (isolated Electron, muted audio, test
  audio file and scripted transcripts, engine voice, screenshots); receipt
  `docs/parity-workstreams/receipts/1629-voice-avatar-20261020/`. A second voice session in the same
  run (`PART=bargein`, also part of the default run) asks for a long reply and plays a spoken
  interruption from the test audio file while the reply is spoken: the face must go idle with the
  panel's barge-in (no further sentence started), and the samples taken while speaking record the
  gestures shown.
