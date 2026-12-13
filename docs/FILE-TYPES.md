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

## What will not shrink

If a seat is not smaller than the original, ResZ stores the file. That is the correct result for most MP3s, MP4s, JPEGs, and zip files. The pack can still be sent, and the restore is still exact.

## What will shrink

PCM audio, logs, CSV, JSON, source, and other data with repeated or slowly changing bytes. A pure tone is an extreme case. Stereo PCM can shrink further when each channel is split into its own plane, or into mid/side, and that layout is smaller. Speech and music WAVs shrink less. An MP3 or MP4 that is already entropy-coded usually stays within a few percent of its original size. Measure the file you have. The pack report is the measurement.
