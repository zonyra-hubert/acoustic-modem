# Earshot

Sends text, links and Wi-Fi logins to a nearby device as sound. One device's speaker plays 4-FSK tones, the other's
microphone decodes them. No server, and no network once the page has been opened.

Files are too big for sound (3.5 bytes a second), so the **Files** tab uses sound only to connect: the devices play each
other a short code, then send files of any size directly over the local network (WebRTC, encrypted, no internet).

## Run

```bash
npm install
npm run dev        # this computer only
npm run dev:lan    # HTTPS on the local network, for testing with a phone (accept the certificate warning)
npm run build      # static files in dist/, host anywhere with HTTPS
```

Browsers allow the microphone and AudioWorklet only over HTTPS or on localhost.

Checks: `npm run lint`, `npm run type-check`, `npm test` (DSP over simulated rooms, about 80 s), `npm run test:e2e`
(the built app in headless Chrome, with a WAV file as its microphone, then two copies that pair and transfer files;
nothing is played or recorded; about 8 minutes).

## First test on real hardware

1. Open **Loopback test** and run the **Internal** route. It must say Decoded, with 0 wrong tones.
2. Run **Speaker to microphone** with the volume up. *Wrong tones* and *Signal to noise* show how much margin there is.
3. If near-ultrasonic fails and audible works, the speaker or microphone does not reach 18 kHz. Use audible mode.
   Bluetooth headsets never reach it.

## Wire format

| Part | Content |
| --- | --- |
| Sweep | 150 ms linear chirp, 17 to 20 kHz (audible: 2 to 4.5 kHz), then 40 ms of silence |
| Header | version and mode, payload length; 2 bytes |
| Payload | 1 to 255 bytes of UTF-8 |
| CRC-16-CCITT | over header and payload |
| End tone | 100 ms |

Header and body are Hamming(7,4) coded and interleaved as two blocks, two bits per 40 ms tone. Change anything in
`src/dsp/constants.ts` and both devices need the new version.

Real throughput is 50 bps raw, 28.6 bps after Hamming(7,4), so about 0.28 s per byte. A 41-byte Wi-Fi login takes 13.0 s.

## Files

1. Put both devices on the same Wi-Fi or on one phone's hotspot. Internet is not needed.
2. Receiving device: Files, **Receives files**, **Listen**. Sending device: Files, choose files, **Connect**.
3. After about 40 s both screens show a six-digit number. Confirm that it matches, first on the sender.

How it works:

- A code holds the certificate fingerprint, ICE credentials and up to three local addresses (`src/lib/pairing.ts`).
- Both sides create an offer and later treat the other's as the answer, so neither starts connecting, and timing out,
  while a code is still playing. A repeated code always gets a fresh connection (`src/lib/link.ts`).
- The six digits cover both certificates and a committed random number from each side, so a device in the middle has
  one guess in a million (`src/lib/transfer.ts`).
- At most 32 MB is on the way at once, acknowledged as it is written to disk, so memory stays flat (2.5 GB was
  received with no process above 0.35 GB).
- Chrome and Edge on desktop write straight to the place you pick. Others use private browser storage, and you save the
  files from there. Without that, files are held in memory, up to 512 MB.
- There is no resume: an interrupted transfer starts again.

## Where this differs from the specification

- **Interleaver added.** One wrong 4-FSK tone flips two bits; Hamming(7,4) fixes one per codeword. Without
  interleaving, the FEC could not fix a single bad tone.
- **Sync is a matched filter**, not an energy threshold, so noise, voices and steady tones do not trigger it.
- **Goertzel runs in 8 ms slices**, which puts the other tones on exact nulls and tolerates a moving device. Tone gains
  are measured from the sweep, because small speakers are uneven at 18 kHz.
- **Soft-decision Hamming**, clock tracking, and recovery from dropped or repeated audio.
- **The receiver listens on both bands**, so it never has to know the sender's mode.
- Only http and https links can be opened, because anyone in earshot can send a message.

## Limits

- Sound is not encrypted (files are): anyone in earshot running Earshot can read a message. Do not send secrets you would not say aloud.
- One-way: the sender cannot know whether a message arrived.
- Browsers cannot join a Wi-Fi network, so the receiver shows the password to copy.
- A dropout during the first 0.6 s of symbols (the header) loses the message, and so do several long ones.
