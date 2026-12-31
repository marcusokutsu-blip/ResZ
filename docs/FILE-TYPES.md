# File types

ResZ is type-blind. The packer never looks at a MIME type or an extension except to keep the file name.

Anything you can drop in is a candidate:

- audio: `.wav`, `.mp3`, `.flac`, `.aac`, `.ogg`, `.m4a`
- video: `.mp4`, `.mov`, `.webm`, `.mkv`
- images, archives, documents, source, and files with no extension

Confirmed on real media, not just headers:

1. `tone.wav` was generated with ffmpeg as 16 kHz mono PCM, one second of a 440 Hz sine. Packed with the tight seat. 32,078 bytes became 1,972. Direct seat. FNV-1a matched after restore.
2. `tone.mp3` was that WAV encoded with LAME. 2,312 bytes became 2,027. Step residual. Exact restore. The ratio is small because MP3 is already an entropy code.
3. `clip.mp4` was a one-second H.264 test picture with AAC audio. 15,276 bytes became 14,619. Direct seat. Exact restore. Same reason: the elementary streams are already packed.
4. A `.txt` file rode in the same multi-file pack and came back with its name.

The included test does not need ffmpeg. It builds:

- a RIFF/WAVE PCM file named `tone.wav`
- three MPEG-1 Layer III frames named `clip.mp3`
- an `ftyp` + `mdat` ISO BMFF file named `clip.mp4`

and requires `openPack` to return the same names and the same bytes.

## 0.3 seats by type

- **16-bit PCM WAV.** The header is peeled. Tight tries the LMS seat on the samples, and the range seat on flash and tight. Stereo files still try the planar and mid/side front. A pure periodic tone can still win on `pcm1`.
- **8-bit PGM and PPM.** Tight tries the MED seat when the file is a well-formed P5 or P6 with maxval 255. PNG and JPEG stay on the byte seats unless a seat shrinks them.
- **Text, CSV, logs, source.** Tight tries the mixer up to 2 MB. Long-run binaries such as `kennedy.xls` can still win on the direct seat.
- **Hybrid LOSSY.** Only effort `hybrid`, and only a 16-bit PCM WAV. The restored file is quantized. SNR and NMR are objective proxies, not a listening test.

## What will not shrink

If a seat is not smaller than the original, ResZ stores the file. That is the correct result for most MP3s, MP4s, JPEGs, and zip files. The pack can still be sent, and the restore is still exact.

JPEG XL is smaller than the MED seat on the Kodak PPM/PGM files in the 0.3 comparison. xz is smaller than ResZ on `kennedy.xls` and `ptt5`.

## What will shrink

PCM audio, logs, CSV, JSON, source, PGM/PPM, and other data with repeated or slowly changing bytes. A pure tone is an extreme case. Stereo PCM can shrink further when each channel is split into its own plane, or into mid/side, and that layout is smaller. Speech and music WAVs shrink more with the LMS seat than with the 0.2 PCM seats. An MP3 or MP4 that is already entropy-coded usually stays within a few percent of its original size. Measure the file you have. The pack report is the measurement.
