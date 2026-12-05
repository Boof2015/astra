# Local library scanner v2 performance

Astra v1 at `4d323d9` and scanner v2 scanned disposable libraries on the internal SSD of a 15-logical-CPU Apple M5 Pro. Each value is the median of three runs after one warm-up. Each initial import used a fresh SQLite database. These are warm-filesystem measurements.

## While music is playing

Astra's native CoreAudio backend played silent stereo PCM at 48 kHz throughout each scan. The library started with 400 files in four mapped roots. The album addition brought it to 412. Formats were MP3, FLAC, Ogg Vorbis, Opus and M4A. The FLACs were three minutes long with embedded PNG covers. The other fixtures were one second long.

All numbers are milliseconds. Total covers the scanner transaction, including cleanup, artist-image refresh, commit and persistence. File processing covers the wall time from starting file workers until they drain. The loop gap is the largest interval observed by a 5 ms timer during a scan, summarized across runs. The harness calls the main-process services directly and excludes renderer refresh and IPC delivery.

| Workload | Total v1 | Total v2 | File processing v1 | File processing v2 | Loop gap v1 | Loop gap v2 |
|---|---:|---:|---:|---:|---:|---:|
| Initial import | 1,895.2 | 420.4 | 1,871.6 | 400.6 | 8.3 | 8.7 |
| Unchanged library | 16.1 | 7.2 | 4.3 | 2.3 | 5.9 | 6.6 |
| Add 12-track album | 100.1 | 32.2 | 83.1 | 21.8 | 8.2 | 6.6 |
| Change one file's timestamp | 21.9 | 13.2 | 5.4 | 3.1 | 8.3 | 7.2 |
| Force rescan | 1,963.7 | 419.1 | 1,930.6 | 391.6 | 9.8 | 10.2 |

Both versions produced the same digest of track paths, titles, artist and album tags, audio properties, artwork hashes and ReplayGain fields. Across all rounds both recorded zero native playback errors and zero sampled playhead delays over 100 ms. The playhead samples measure continuity at that resolution. Individual hardware-buffer underruns require finer instrumentation.

For the unchanged scan, v2 checked 400 files, read zero tags, launched zero probes and wrote zero track rows. Cleanup issued zero additional track stat calls, down from 400. For the force scan, v2 read 412 tags and made 332 probe requests. During that run discovery took 1.3 ms, the existing-track lookup took 0.6 ms, per-folder finalization took 22.0 ms and operation finalization took 4.7 ms. Tag reads accumulated 800 ms and probes accumulated 2,006 ms across concurrent tasks. These overlapping times are reported separately from wall time.

## Worker selection

With the v1 lookup and cleanup still in place, the same 400-file fixture gave the following median times. File and subprocess limits were varied independently.

| File limit | Subprocess limit | Initial import (ms) | Force rescan (ms) |
|---:|---:|---:|---:|
| 1 | 1 | 1,875 | 1,959 |
| 2 | 2 | 1,044 | 1,083 |
| 4 | 2 | 891 | 933 |
| 4 | 4 | 574 | 617 |
| 6 | 6 | 450 | 469 |
| 7 | 6 | 419 | 439 |
| 7 | 7 | 418 | 435 |
| 8 | 4 | 499 | 529 |
| 8 | 5 | 425 | 448 |
| **8** | **6** | **403** | **429** |
| 8 | 7 | 416 | 427 |
| 8 | 8 | 396 | 416 |

Eight file tasks and six subprocess slots were the smallest tested limits within 5% of the fastest median for both workloads. V2 uses half the available logical CPUs rounded up, with ceilings of eight file tasks and six subprocesses. Rounding up gives this 15-CPU machine the tested eight-file setting. Each task budget also respects the amount of pending work.

## Library size

The same five scenarios ran without playback on one 20-file root and four 300-file roots. Values are total scanner wall time in milliseconds. The larger roots already qualified for v1's four workers.

| Workload | 20 files v1 | 20 files v2 | 1,200 files v1 | 1,200 files v2 |
|---|---:|---:|---:|---:|
| Initial import | 101.9 | 25.4 | 1,680.3 | 1,141.2 |
| Unchanged library | 1.2 | 0.7 | 40.1 | 19.3 |
| Add album | 80.0 | 21.0 | 81.7 | 54.7 |
| Change one file's timestamp | 3.0 | 2.4 | 55.4 | 35.3 |
| Force rescan after album addition | 172.5 | 40.1 | 1,717.9 | 1,166.3 |

On the large force scan the median maximum main-loop gap increased from 19.0 to 26.7 ms. These synthetic runs used the internal SSD. Network-share tuning remains unverified.

## External HDD and internal SSD with the same music

Both drives contained the same 1,850 eligible files across 23 music folders (55.69 GiB). FLAC accounted for 1,731 files. Each drive was configured as one mapped root, so v1 already used its four file workers. V2 used eight file workers with six subprocess slots. Both versions ran on the same Mac with ReplayGain and tag ratings enabled. The scans read the music in place and used separate temporary SQLite databases and artwork caches on the internal SSD.

The external drive used USB and exFAT. Before each run marked **after remount**, macOS cleanly unmounted the volume, remounted it, and the harness verified its identity. The two force pairs ran in opposite version order. The internal system volume stayed mounted. Timings include the complete main-process scan operation. Values are medians when there was more than one run per version. These runs measured scanning without a playback load.

| Workload | Runs per version | Total v1 | Total v2 | File processing v1 | File processing v2 |
|---|---:|---:|---:|---:|---:|
| HDD, initial import after remount | 1 | 49.93 s | 50.12 s | 49.11 s | 49.35 s |
| HDD, unchanged after remount | 2 | 194 ms | 147 ms | 46 ms | 57 ms |
| HDD, force after remount | 2 | 49.51 s | 49.71 s | 49.17 s | 49.45 s |
| HDD, repeat unchanged scan | 3 | 82 ms | 70 ms | 12 ms | 12 ms |
| HDD, repeat force scan | 3 | 31.40 s | 39.73 s | 31.27 s | 39.25 s |
| SSD, initial import | 1 | 4.65 s | 3.58 s | 4.54 s | 3.47 s |
| SSD, repeat unchanged scan | 3 | 81 ms | 64 ms | 11 ms | 12 ms |
| SSD, repeat force scan | 3 | 4.64 s | 3.16 s | 4.54 s | 3.08 s |

The paired HDD force scans took 49.36–49.67 s with v1 and 49.71 s with v2. The physical disk transferred about 1,508 MB during each run. Without a remount the HDD repeat force scans varied widely, from 21.2–39.0 s on v1 and 21.1–47.3 s on v2. Device traffic also varied, from 137–1,435 MB across those repeat scans. The after-remount pairs give the more consistent comparison.

For unchanged HDD scans after remounting, missing-track cleanup fell from 21.3 ms to 3.8 ms. V1 rechecked 1,850 file paths in cleanup and v2 rechecked zero. For force scans after remounting, more than 99% of elapsed time went to processing files in both versions. V2 at `730386a` requested 1,826 external audio probes per force scan. All 1,731 FLACs ended up with an empty codec profile. That version treated a missing profile as a reason to run a probe.

Every measured scan produced the same digest of relative paths, tags, duration, codec and channel properties, artwork hashes and ReplayGain fields across both versions and drives. Both modes returned zero scan errors. Each unchanged scan parsed zero tracks. Each force scan parsed all 1,850.

### HDD worker comparison

The same v2 force scan ran with lower file and subprocess limits, with a fresh remount before each run.

| File tasks | Subprocess slots | Runs | Median force scan | Median disk traffic |
|---:|---:|---:|---:|---:|
| 1 | 1 | 1 | 53.03 s | 1,508 MB |
| 2 | 2 | 1 | 54.79 s | 1,508 MB |
| 4 | 4 | 1 | 49.69 s | 1,508 MB |
| 8 | 6 | 2 | 49.71 s | 1,508 MB |

## Skipping redundant native FLAC probes

We reran scanner v2 at `730386a` and compared it with a change to codec detection on the same 1,850-file library. Both used eight file workers and six subprocess slots. The tag reader verifies the native FLAC header and reads the codec, channel count and sample rate from its STREAMINFO block. When those fields are present and valid on a FLAC file, the scanner can store the usual `flac` codec value and leave the profile empty. It still reads tags and embedded artwork on every force scan. Mislabeled files and parser failures retain their probe fallback.

| Workload | Runs per version | Total before | Total after | File processing before | File processing after |
|---|---:|---:|---:|---:|---:|
| HDD, initial import after remount | 1 | 50.08 s | 37.50 s | 49.32 s | 37.16 s |
| HDD, force after remount | 2 | 48.94 s | 37.12 s | 48.68 s | 36.93 s |
| HDD, unchanged after remount | 1 | 116 ms | 144 ms | 55 ms | 45 ms |
| SSD, initial import | 1 | 3.57 s | 1.82 s | 3.47 s | 1.73 s |
| SSD, repeat force scan | 3 | 3.16 s | 1.77 s | 3.07 s | 1.68 s |
| SSD, repeat unchanged scan | 3 | 45 ms | 44 ms | 11 ms | 11 ms |

The HDD force pairs ran in opposite orders after clean remounts. Median physical disk traffic fell from 1,508 MB to 786 MB. The SSD stayed mounted and its repeat force scans used a warm filesystem cache. Every force scan parsed 1,850 files. The change eliminated 1,731 of 1,826 probes (94.8%). Unchanged scans parsed zero files and launched zero probes in both versions.

The two versions produced identical per-track metadata on both drives, including tags, artwork hashes, ReplayGain, audio properties, all 12 Atmos identifications and all four IAMF identifications. Every scan finished with zero errors. The tag reader alone reported the correct channel count on all 1,731 native FLACs, including the six- and eight-channel files. Its codec name differed from the stored one only in capitalization.

All 95 remaining probes contributed information on this library. For 77 AAC files they supplied the profile (75 LC and two HE-AAC). For 12 Dolby Digital Plus files they identified six channels and Atmos where the tag reader reported two channels and no codec. Five WAVs gained the specific PCM encoding, and one Opus file needed fallback to identify the codec and channels.

## Experiments after the FLAC probe change

The baseline for these experiments was `10ca806`. We verified the two copies of the 1,850-track library by relative path and file size. The HDD force scans each followed a clean remount. The SSD force scans used a warm filesystem cache. Each scan used a temporary database and artwork cache on the internal SSD.

### FLAC read order

The installed tag reader checks for ID3v1 and APEv2 at the end of a FLAC, reads the native metadata at the front, then visits the end again. A trace of the 1,731 FLACs found 5,193 trailer reads and zero appended ID3v1 or APEv2 tags. An isolated copy of the reader parsed the front first, then checked the final 128 bytes once. A matching signature invoked the existing trailer parser, including its handling of stacked tags and Lyrics3 offsets.

On a traced FLAC, the prototype reduced file reads from twelve to ten and trailer reads from three to one. Ten fixture variants returned identical parser results with default options, skipped covers, and skipped post-headers. Cases included ID3v1, APEv2, both together, a Lyrics3 trailer between APEv2 and ID3v1, leading ID3v2, embedded artwork, and short or malformed input.

| Force scan at eight workers | Runs per reader | Current reader, median | Front first, median |
|---|---:|---:|---:|
| HDD after remount | 3 | 37.07 s | 37.44 s |
| SSD, warm | 6 | 1.777 s | 1.753 s |

The two readers ran in alternating order for the paired comparisons. Median HDD traffic was 786 MB with either reader. The 24 ms difference on the SSD was smaller than the run-to-run variation. These measurements support keeping the current reader.

### Worker counts with the committed reader

| File workers | Probe slots | HDD after remount | Warm SSD |
|---:|---:|---:|---:|
| 1 | 1 | 40.56 s | 2.66 s |
| 2 | 2 | 38.48 s | 2.15 s |
| 4 | 4 | **33.98 s** | 1.87 s |
| 8 | 6 | 37.07 s | **1.77 s** |

Each entry is the median of two force scans, with three runs for eight workers on HDD. The lower HDD limits ran in descending then ascending order. Four workers saved 3.09 s on this HDD compared with eight. All settings transferred approximately 786 MB. Eight workers saved 96 ms on the internal SSD compared with four. These results cover one external USB HDD and one warm internal SSD on the same Mac.

### Repeated embedded artwork

A separate warm SSD experiment shared the result of each exclusive artwork-cache write by destination for the duration of one scan. Failed writes remained eligible for retry. Each track still read and hashed its own embedded image. Compared with the same scanner instrumented to count writes, sharing eliminated 419 of 1,834 file-create attempts, leaving 1,415. Across six force scans per version in alternating order, the median fell from 1.787 s to 1.778 s, with overlapping timings. The artwork cache already contained the images from the initial import.

All 52 scans in these experiments produced the same per-track metadata digest, with zero scan errors, 12 Atmos tracks and four IAMF tracks. Every force scan parsed all 1,850 files and made 95 probes. The unchanged scans parsed zero files.

## Mixed-format metadata and probe checks

A temporary 28-track library exercised all 14 indexed extensions. It included tagged fixtures from Astra Mobile, generated ratings and ReplayGain tags, and standalone and MP4-wrapped IAMF conformance files. Checks covered import, an unchanged scan, force scan, one actual tag edit, addition and removal, and reopening the database.

The scanner passed all 260 fixture checks after correcting raw AAC duration, structured album-artist credits, ASF artist order where the display credit identifies each name, Vorbis track/disc aliases, and embedded cover selection. For existing library rows, a force scan rereads these fields.

With those fixes in place, a force scan made 17 probes. Requiring matching single-audio-stream evidence from the tag reader eliminated five Opus probes and two ALAC probes. All six scan snapshots matched with and without the shortcut. Mixed-stream ALAC, mislabeled files, and incomplete stream information still follow the probe path. On the 1,850-track library, both versions made 95 probes per force scan and produced identical track metadata, including the 12 Atmos and four IAMF identifications.

In four paired warm SSD force scans per version, the full set of changes took a median of 1,775 ms against 1,791 ms at `10ca806`. The run times overlapped. With the same 95 probes on that library, this comparison shows little change in scan time.

## Reproducing the synthetic benchmark

```sh
npm run benchmark:local-scanner -- --count 400 --roots 4 --rounds 4 --output /tmp/scan.json
npm run benchmark:local-scanner -- --count 400 --roots 4 --playback --output /tmp/scan-playing.json
```

Use `--workers` and `--probes` to override limits in the benchmark, or `--storage` to place its disposable fixture and database on another volume. The JSON includes every round and the per-stage counters. Playback uses the native output device and requires its built addon. To reproduce the v1 baseline, copy the same benchmark script into a checkout of the baseline revision and run it with the Electron Node test loader specified at the top of the script.
