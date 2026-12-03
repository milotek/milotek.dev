/**
 * @fileoverview ListenBrainz "Now Playing" widget with audio preview playback
 * and real-time Web Audio spectrum visualization.
 */

interface RecentTrack {
  readonly name: string;
  readonly artist: string;
  readonly url: string;
  readonly coverUrl?: string;
  /** Unix timestamp in seconds when scrobbled; omitted while playing live. */
  readonly listenedAt?: number;
}

interface ListenBrainzListen {
  readonly listened_at?: number;
  readonly playing_now?: boolean;
  readonly track_metadata?: {
    readonly artist_name?: string;
    readonly track_name?: string;
    readonly mbid_mapping?: {
      readonly caa_id?: number;
      readonly caa_release_mbid?: string;
    };
  };
}

interface ListenBrainzResponse {
  readonly payload?: {
    readonly listens?: readonly ListenBrainzListen[];
  };
}

interface NowPlayingStrings {
  readonly live: string;
  readonly ago: string;
  readonly units: string;
  readonly play: string;
  readonly pause: string;
  readonly mute: string;
  readonly unmute: string;
  readonly broke: string;
}

interface TrackAnalysis {
  readonly levels: readonly number[];
  readonly beats: readonly number[];
  /** Precomputed analyser bars, `SPECTRUM_FPS` frames a second, one base64 digit per bar. */
  readonly spectrum?: string;
}

const LISTENBRAINZ_API_URL = 'https://api.listenbrainz.org/1';
const AUDIO_ARCHIVE_URL = 'https://files.tek.rip/Downloads/randomsongslol/';

const TIME_DIVISORS: readonly number[] = [60, 60, 24, 7, 4.35, 12];
const FRESHNESS_MS_PER_PERCENT = 36_000;
const WAVEFORM_BARS = 14;
const FFT_SIZE = 2048;
const LISTENBRAINZ_FETCH_LIMIT = 50;
const RECENT_TRACK_COUNT = 50;
const LIVE_POLL_MS = 30_000;
const SPECTRUM_FPS = 10;
const SPECTRUM_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** How long a scrub snippet keeps playing after the pointer stops moving. */
const SCRUB_GRAIN_MS = 90;
/** How far playback may drift from the pointer before a scrub seeks again. */
const SCRUB_DRIFT_SEC = 0.15;
const SCRUB_MIN_RATE = 0.5;
const SCRUB_MAX_RATE = 3;

/** A drag across the waveform in progress. */
interface Scrub {
  readonly wasPlaying: boolean;
  ratio: number;
  lastMs: number;
}

/** Keeps only the most recent listen of each unique track, up to `maxCount`. */
function deduplicateTracks(
  tracks: readonly RecentTrack[],
  maxCount: number,
): RecentTrack[] {
  const seen = new Set<string>();
  const unique: RecentTrack[] = [];

  for (const track of tracks) {
    const key = `${track.artist}\0${track.name}`.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(track);
    if (unique.length >= maxCount) {
      break;
    }
  }

  return unique;
}

/** Formats elapsed time since `timestampMs` using localized short units. */
function formatRelativeAge(timestampMs: number, strings: NowPlayingStrings): string {
  const units = strings.units.split(' ');
  let value = Math.max(1, (Date.now() - timestampMs) / 1000);
  let index = 0;

  while (index < TIME_DIVISORS.length && value >= (TIME_DIVISORS[index] ?? Infinity)) {
    value /= TIME_DIVISORS[index] ?? 1;
    index += 1;
  }

  return strings.ago
    .replace('{n}', String(Math.round(value)))
    .replace('{unit}', units[index] ?? '');
}

/** Formats seconds as `m:ss`. */
function formatClock(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/** Where minipc keeps a track's files in the audio archive, minus the extension. */
function archiveUrl(track: RecentTrack): string {
  const name = `${track.artist} - ${track.name}`.replace(/[/\\:*?"<>|]/g, '');
  return AUDIO_ARCHIVE_URL + encodeURIComponent(name);
}

/** Checks whether a matching preview exists in the static audio archive. */
async function findPreviewUrl(track: RecentTrack): Promise<string | undefined> {
  const candidate = `${archiveUrl(track)}.m4a`;
  const response = await fetch(candidate, {method: 'HEAD'});
  return response.ok ? candidate : undefined;
}

/** Builds a smooth closed SVG path from normalized bar heights in `[0, 1]`. */
function buildWaveformPath(heights: readonly number[]): string {
  const span = Math.max(1, heights.length - 1);
  let prevX = 0;
  let prevY = 100 - (heights[0] ?? 0) * 100;
  let path = `M0 100 L${prevX},${prevY}`;

  for (let i = 1; i < heights.length; i += 1) {
    const x = (i / span) * 100;
    const y = 100 - (heights[i] ?? 0) * 100;
    path += ` Q${prevX} ${prevY} ${(prevX + x) / 2} ${(prevY + y) / 2}`;
    prevX = x;
    prevY = y;
  }

  return `${path} L${prevX},${prevY} L100 100Z`;
}

/** Computes a sweeping pulse height for idle and loading animations. */
function computeSweepHeight(position: number, nowMs: number, periodSec: number): number {
  const phase = ((((nowMs / 1000 - position) / periodSec) % 1) + 1) % 1;
  const pulse = Math.max(0, 1 - Math.abs(phase - 0.2) / 0.2);
  return 0.1 + 0.9 * pulse * pulse;
}

/** Creates the bouncing error banner DOM element without using `innerHTML`. */
function createErrorBanner(message: string): HTMLParagraphElement {
  const banner = document.createElement('p');
  banner.className = 'error-banner';
  const outer = document.createElement('span');
  const inner = document.createElement('span');
  inner.textContent = message;
  outer.append(inner);
  banner.append(outer);
  return banner;
}

/** Attaches preview playback and live FFT waveform rendering to a widget. */
function createWaveformPlayer(
  root: HTMLElement,
  audio: HTMLAudioElement,
  strings: NowPlayingStrings,
): (previewUrl?: string, liveSinceSec?: number) => void {
  const container = root.querySelector<HTMLElement>('.audio-player');
  const playButton = container?.querySelector<HTMLButtonElement>('.play-button');
  const waveform = container?.querySelector<SVGSVGElement>('.waveform');
  const [currentTimeEl, totalTimeEl] =
    container?.querySelectorAll<HTMLElement>('.track-time span') ?? [];

  if (!container || !playButton || !waveform || !currentTimeEl || !totalTimeEl) {
    return () => {};
  }

  const paths = [...waveform.querySelectorAll('path')];
  let previewUrl: string | undefined;
  let isLive = false;
  let liveStartMs: number | undefined;
  let heights = Array<number>(WAVEFORM_BARS).fill(0.1);
  const peaks = Array<number>(WAVEFORM_BARS).fill(0.25);
  let staticShape: readonly number[] | undefined;
  let beats: readonly number[] = [];
  let spectrum = '';
  let nextBeatIndex = 0;
  let flash = 0;
  let lastTime = 0;
  let isHovering = false;
  let scrub: Scrub | undefined;
  let grainTimer = 0;
  let pendingSeekSec: number | undefined;

  let analyser: AnalyserNode | undefined;
  let bins: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  let binEdges: number[] = [];

  const pause = (): void => {
    audio.pause();
    container.dataset.state = 'paused';
    playButton.setAttribute('aria-label', strings.play);
  };

  /** Silences a live track but keeps its clock running from where it was. */
  const goLive = (): void => {
    if (liveStartMs && !audio.paused) {
      liveStartMs = performance.now() - audio.currentTime * 1000;
    }
    audio.pause();
    container.dataset.state = 'live';
    playButton.setAttribute('aria-label', strings.unmute);
  };

  const getLiveTime = (): number =>
    ((performance.now() - (liveStartMs ?? 0)) / 1000) % audio.duration;

  const getPointerRatio = (event: MouseEvent): number => {
    const {left, width} = waveform.getBoundingClientRect();
    return width > 0 ? Math.min(1, Math.max(0, (event.clientX - left) / width)) : 0;
  };

  /** A bar's analyser level, or the precomputed one at the clock while live and muted. */
  const getBarLevel = (barIndex: number, state?: string): number | undefined => {
    if (state === 'playing') {
      const start = binEdges[barIndex] ?? 0;
      const end = binEdges[barIndex + 1] ?? start + 1;
      let sum = 0;
      for (let bin = start; bin < end; bin += 1) {
        sum += bins[bin] ?? 0;
      }
      return sum / Math.max(1, end - start) / 255;
    }
    if (state === 'live' && spectrum && liveStartMs) {
      const frame = getLiveTime() * SPECTRUM_FPS;
      const index = Math.floor(frame);
      const at = (i: number): number =>
        Math.max(0, SPECTRUM_DIGITS.indexOf(spectrum[i * WAVEFORM_BARS + barIndex] ?? 'A')) / 63;
      return at(index) + (at(index + 1) - at(index)) * (frame - index);
    }
    return undefined;
  };

  const computeTargetHeight = (barIndex: number, nowMs: number): number => {
    const state = container.dataset.state;
    // Hovering or scrubbing shows the whole song, so you can see where you'll land.
    if ((isHovering || scrub) && staticShape) {
      return staticShape[barIndex] ?? 0.1;
    }
    const level = getBarLevel(barIndex, state);
    if (level !== undefined) {
      const peak = Math.max(level, (peaks[barIndex] ?? 0.25) * 0.995, 0.15);
      peaks[barIndex] = peak;
      return Math.max(0.06, (level / peak) ** 2);
    }
    if (state !== 'loading' && staticShape) {
      return staticShape[barIndex] ?? 0.1;
    }
    return computeSweepHeight(barIndex / WAVEFORM_BARS, nowMs, state === 'loading' ? 1.2 : 2.4);
  };

  const renderFrame = (nowMs: number): void => {
    const state = container.dataset.state;
    const isPlaying = state === 'playing';
    if (analyser && isPlaying) {
      analyser.getByteFrequencyData(bins);
    }

    const time = scrub
      ? scrub.ratio * audio.duration
      : state === 'live' && liveStartMs
        ? getLiveTime()
        : audio.currentTime;
    // Jumping around while scrubbing would flash on every beat it skips.
    if (time < lastTime || scrub) {
      const ahead = beats.findIndex((beatSec) => beatSec > time);
      nextBeatIndex = ahead < 0 ? beats.length : ahead;
    }
    lastTime = time;

    while (
      nextBeatIndex < beats.length &&
      (beats[nextBeatIndex] ?? Infinity) <= time
    ) {
      flash = 1;
      nextBeatIndex += 1;
    }

    flash *= 0.88;
    waveform.style.setProperty('--flash', flash.toFixed(2));

    const ease = isPlaying || state === 'live' ? 0.45 : 0.1;
    heights = heights.map((height, i) => height + (computeTargetHeight(i, nowMs) - height) * ease);

    const pathData = buildWaveformPath(heights);
    for (const path of paths) {
      path.setAttribute('d', pathData);
    }

    if (audio.duration) {
      waveform.style.setProperty('--progress', String(time / audio.duration));
      currentTimeEl.textContent = formatClock(time);
      totalTimeEl.textContent = formatClock(audio.duration);
    }

    window.requestAnimationFrame(renderFrame);
  };

  const connectAnalyser = (): void => {
    if (!analyser) {
      const ctx = new AudioContext();
      analyser = ctx.createAnalyser();
      analyser.fftSize = FFT_SIZE;
      analyser.smoothingTimeConstant = 0.55;
      analyser.maxDecibels = -10;
      bins = new Uint8Array(analyser.frequencyBinCount);
      const firstBin = Math.round(40 / (ctx.sampleRate / analyser.fftSize));
      binEdges = Array.from({length: WAVEFORM_BARS + 1}, (_, i) =>
        Math.round(firstBin * 400 ** (i / WAVEFORM_BARS)),
      );
      ctx.createMediaElementSource(audio).connect(analyser);
      analyser.connect(ctx.destination);
    }
  };

  playButton.addEventListener('click', () => {
    if (!previewUrl) {
      return;
    }
    const stop = isLive ? goLive : pause;
    if (!audio.paused || container.dataset.state === 'loading') {
      stop();
      return;
    }

    connectAnalyser();
    if (container.dataset.state === 'live' && liveStartMs) {
      audio.currentTime = getLiveTime();
    }
    playButton.setAttribute('aria-label', isLive ? strings.mute : strings.pause);
    container.dataset.state = 'loading';
    audio.play().catch(stop);
  });

  audio.addEventListener('playing', () => {
    // Scrub snippets play and pause the audio without changing the player's state.
    if (!scrub && !audio.paused) {
      container.dataset.state = 'playing';
    }
  });
  audio.addEventListener('ended', pause);
  audio.addEventListener('seeked', () => {
    if (pendingSeekSec !== undefined) {
      audio.currentTime = pendingSeekSec;
      pendingSeekSec = undefined;
      return;
    }
    const ahead = beats.findIndex((beatSec) => beatSec > audio.currentTime);
    nextBeatIndex = ahead < 0 ? beats.length : ahead;
  });

  /** Seeks, queueing behind a seek in flight so a fast drag doesn't pile them up. */
  const seekTo = (seconds: number): void => {
    if (audio.seeking) {
      pendingSeekSec = seconds;
    } else {
      audio.currentTime = seconds;
    }
  };

  /** Seeking desyncs from the fake live clock, so the track becomes a normal player. */
  const leaveLive = (): void => {
    if (!isLive) {
      return;
    }
    isLive = false;
    container.removeAttribute('data-live');
    audio.loop = false;
    if (audio.paused) {
      pause();
    } else {
      playButton.setAttribute('aria-label', strings.pause);
    }
  };

  /** Plays a short, pitch-shifted snippet at `seconds`, like dragging a tape head. */
  const playGrain = (seconds: number, speed: number): void => {
    if (Math.abs(audio.currentTime - seconds) > SCRUB_DRIFT_SEC) {
      seekTo(seconds);
    }
    audio.preservesPitch = false;
    audio.playbackRate = Math.min(SCRUB_MAX_RATE, Math.max(SCRUB_MIN_RATE, speed));
    if (audio.paused) {
      audio.play().catch(() => {});
    }
    window.clearTimeout(grainTimer);
    grainTimer = window.setTimeout(() => {
      audio.pause();
    }, SCRUB_GRAIN_MS);
  };

  /** Drops any scrub in progress and puts playback speed back to normal. */
  const stopScrubbing = (): Scrub | undefined => {
    const ended = scrub;
    scrub = undefined;
    window.clearTimeout(grainTimer);
    audio.playbackRate = 1;
    audio.preservesPitch = true;
    return ended;
  };

  waveform.addEventListener('pointerenter', () => {
    isHovering = true;
    // Load the song's length up front so the first drag can seek.
    if (
      previewUrl &&
      audio.preload === 'none' &&
      audio.readyState === HTMLMediaElement.HAVE_NOTHING &&
      container.dataset.state !== 'loading'
    ) {
      audio.preload = 'metadata';
      audio.load();
    }
  });
  waveform.addEventListener('pointerleave', () => {
    isHovering = false;
  });

  waveform.addEventListener('pointerdown', (event: PointerEvent) => {
    if (!audio.duration || event.button !== 0) {
      return;
    }
    leaveLive();
    waveform.setPointerCapture(event.pointerId);
    const ratio = getPointerRatio(event);
    scrub = {wasPlaying: !audio.paused, ratio, lastMs: event.timeStamp};
    seekTo(ratio * audio.duration);
  });

  waveform.addEventListener('pointermove', (event: PointerEvent) => {
    const ratio = getPointerRatio(event);
    waveform.style.setProperty('--hover', String(ratio));
    if (!scrub || ratio === scrub.ratio) {
      return;
    }
    const elapsedSec = Math.max(0.001, (event.timeStamp - scrub.lastMs) / 1000);
    const speed = (Math.abs(ratio - scrub.ratio) * audio.duration) / elapsedSec;
    scrub.ratio = ratio;
    scrub.lastMs = event.timeStamp;
    playGrain(ratio * audio.duration, speed);
  });

  const endScrub = (): void => {
    const ended = stopScrubbing();
    if (!ended) {
      return;
    }
    seekTo(ended.ratio * audio.duration);
    if (ended.wasPlaying) {
      audio.play().catch(pause);
    } else {
      audio.pause();
    }
  };
  waveform.addEventListener('pointerup', endScrub);
  waveform.addEventListener('pointercancel', endScrub);

  window.requestAnimationFrame(renderFrame);

  return (foundUrl?: string, liveSinceSec?: number) => {
    const wasListening = isLive && !audio.paused;
    stopScrubbing();
    pendingSeekSec = undefined;
    pause();
    container.dataset.state = 'idle';
    isLive = liveSinceSec !== undefined && Boolean(foundUrl);
    liveStartMs = undefined;
    container.toggleAttribute('data-live', isLive);
    audio.loop = isLive;
    audio.preload = isLive ? 'metadata' : 'none';
    previewUrl = foundUrl;
    staticShape = undefined;
    beats = [];
    spectrum = '';
    nextBeatIndex = 0;
    waveform.style.setProperty('--progress', '0');
    currentTimeEl.textContent = formatClock(0);
    totalTimeEl.textContent = formatClock(0);
    playButton.disabled = !foundUrl;

    if (!foundUrl) {
      audio.removeAttribute('src');
      return;
    }

    audio.src = foundUrl;
    if (isLive) {
      goLive();
      // The clock runs silently from when the song started, so unmuting jumps to
      // where it "is" and every visitor and reload lands on the same spot.
      audio.addEventListener(
        'loadedmetadata',
        () => {
          if (!isLive) {
            return;
          }
          const elapsedMs = Math.max(0, Date.now() - (liveSinceSec ?? 0) * 1000);
          liveStartMs = performance.now() - elapsedMs;
          if (wasListening) {
            playButton.click();
          }
        },
        {once: true},
      );
    }
    fetch(foundUrl.replace(/m4a$/, 'json'))
      .then((res) => res.json() as Promise<TrackAnalysis>)
      .then((analysis) => {
        if (previewUrl !== foundUrl) {
          return;
        }
        staticShape = analysis.levels;
        beats = analysis.beats;
        spectrum = analysis.spectrum ?? '';
      })
      .catch(() => {
        // Precomputed waveform and beat metadata are optional.
      });
  };
}

/** Converts a ListenBrainz listen entry into a widget track, if complete. */
function parseListen(listen: ListenBrainzListen, isLive: boolean): RecentTrack | undefined {
  const meta = listen.track_metadata;
  const name = meta?.track_name?.trim();
  const artist = meta?.artist_name?.trim();
  if (!name || !artist) {
    return undefined;
  }
  const caaReleaseMbid = meta?.mbid_mapping?.caa_release_mbid;
  const caaId = meta?.mbid_mapping?.caa_id;
  const coverUrl =
    caaReleaseMbid && caaId
      ? `https://archive.org/download/mbid-${caaReleaseMbid}/mbid-${caaReleaseMbid}-${caaId}_thumb500.jpg`
      : undefined;
  return {
    name,
    artist,
    url: `https://www.last.fm/music/${encodeURIComponent(artist)}/_/${encodeURIComponent(name)}`,
    coverUrl,
    listenedAt: isLive || listen.playing_now ? undefined : listen.listened_at,
  };
}

/** Fetches the most recent ListenBrainz listens, now playing first. */
async function fetchRecentTracks(user: string): Promise<readonly RecentTrack[]> {
  const encodedUser = encodeURIComponent(user);
  const [nowPlayingPayload, listensResponse] = await Promise.all([
    fetch(`${LISTENBRAINZ_API_URL}/user/${encodedUser}/playing-now`)
      .then((res) => (res.ok ? (res.json() as Promise<ListenBrainzResponse>) : undefined))
      .catch(() => undefined),
    fetch(`${LISTENBRAINZ_API_URL}/user/${encodedUser}/listens?count=${LISTENBRAINZ_FETCH_LIMIT}`),
  ]);
  if (!listensResponse.ok) {
    throw new Error(`HTTP ${listensResponse.status}`);
  }
  const listensPayload = (await listensResponse.json()) as ListenBrainzResponse;

  const tracks: RecentTrack[] = [];
  const liveRaw = nowPlayingPayload?.payload?.listens?.[0];
  const live = liveRaw ? parseListen(liveRaw, true) : undefined;
  if (live) {
    tracks.push(live);
  }
  for (const item of listensPayload.payload?.listens ?? []) {
    const parsed = parseListen(item, false);
    if (parsed) {
      tracks.push(parsed);
    }
  }
  return tracks;
}

/**
 * When the now-playing track started, in Unix seconds, as minipc saw it.
 * ListenBrainz can't tell: skips leave no trace and live updates have no start time.
 */
async function fetchLiveStart(recent: readonly RecentTrack[]): Promise<number | undefined> {
  const [live] = recent;
  if (!live || live.listenedAt !== undefined) {
    return undefined;
  }
  const saved = await fetch(`${AUDIO_ARCHIVE_URL}live.json`, {cache: 'no-store'})
    .then((res) => res.json() as Promise<{track: string; since: number}>)
    .catch(() => undefined);
  return saved?.track === `${live.artist} - ${live.name}` ? saved.since : undefined;
}

/** Identifies one listen, so a live track that gets scrobbled counts as changed. */
function listenKey(track?: RecentTrack): string {
  return `${track?.name}\0${track?.artist}\0${track?.listenedAt}`;
}

/** Fetches recent ListenBrainz tracks and hydrates a `.now-playing` widget root. */
async function hydrateWidget(root: HTMLElement): Promise<void> {
  const {user, strings: rawStrings} = root.dataset;
  if (!user || !rawStrings) {
    return;
  }

  const strings = JSON.parse(rawStrings) as NowPlayingStrings;
  const trackEl = root.querySelector<HTMLElement>('.track-title');
  const artistEl = root.querySelector<HTMLElement>('.track-artist');
  const artLink = root.querySelector<HTMLAnchorElement>('.album-art');
  const recentList = root.parentElement?.querySelector<HTMLUListElement>('.recent-tracks');
  const audioEl = root.parentElement?.querySelector<HTMLAudioElement>('.track-audio');
  if (!trackEl || !artistEl || !artLink || !recentList || !audioEl) {
    return;
  }

  try {
    let recent = await fetchRecentTracks(user);
    let tracks = deduplicateTracks(recent, RECENT_TRACK_COUNT);
    let liveSince = await fetchLiveStart(recent);
    const latest = tracks[0];
    if (!latest) {
      throw new Error('No recent tracks returned.');
    }

    const loadPreview = createWaveformPlayer(root, audioEl, strings);
    let current = latest;
    let hasPreview = false;

    const showTrack = (selected: RecentTrack): void => {
      current = selected;
      const link = document.createElement('a');
      link.href = selected.url;
      link.textContent = selected.name;
      trackEl.replaceChildren(link);
      trackEl.title = selected.name;
      artistEl.textContent = selected.artist;

      const archiveCover = `${archiveUrl(selected)}.jpg`;
      artLink.style.backgroundImage = selected.coverUrl
        ? `url("${selected.coverUrl}"), url("${archiveCover}")`
        : `url("${archiveCover}")`;
      artLink.href = selected.url;

      hasPreview = false;
      findPreviewUrl(selected).then(
        (found) => {
          if (current === selected) {
            hasPreview = Boolean(found);
            loadPreview(found, selected.listenedAt !== undefined ? undefined : liveSince);
          }
        },
        () => {
          if (current === selected) {
            loadPreview(undefined);
          }
        },
      );

      recentList.replaceChildren(
        ...tracks.map((track) => {
          const timestampMs =
            track.listenedAt !== undefined ? track.listenedAt * 1000 : Date.now();
          const freshness = Math.max(0, 100 - (Date.now() - timestampMs) / FRESHNESS_MS_PER_PERCENT);

          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = `${track.name} - ${track.artist}`;
          button.classList.toggle('is-selected', track === selected);

          const age = document.createElement('span');
          age.textContent = ` ${track.listenedAt !== undefined ? formatRelativeAge(timestampMs, strings) : strings.live}`;
          age.style.color = `color-mix(in oklab, var(--green) ${freshness}%, var(--dim))`;
          button.append(age);

          button.addEventListener('click', () => {
            window.setTimeout(() => {
              showTrack(track);
            });
          });

          const item = document.createElement('li');
          item.append(button);
          return item;
        }),
      );
    };

    showTrack(latest);

    // Follow the newest listen unless the visitor picked an older one or is
    // listening to something that isn't live. A song minipc hasn't saved yet is
    // looked up again.
    const player = root.querySelector('.audio-player');
    window.setInterval(() => {
      if (
        document.hidden ||
        current !== tracks[0] ||
        (!audioEl.paused && !player?.hasAttribute('data-live'))
      ) {
        return;
      }
      void (async () => {
        const fresh = await fetchRecentTracks(user);
        if (fresh[0] && (!hasPreview || listenKey(fresh[0]) !== listenKey(tracks[0]))) {
          recent = fresh;
          tracks = deduplicateTracks(recent, RECENT_TRACK_COUNT);
          liveSince = await fetchLiveStart(recent);
          showTrack(tracks[0] ?? fresh[0]);
        }
      })().catch(() => {});
    }, LIVE_POLL_MS);
  } catch {
    recentList.previousElementSibling?.remove();
    recentList.replaceChildren();
    root.replaceChildren(createErrorBanner(strings.broke));
  }
}

/** Initializes all `.now-playing` widgets on the page. */
export function initNowPlayingWidgets(): void {
  for (const widget of document.querySelectorAll<HTMLElement>('.now-playing')) {
    void hydrateWidget(widget);
  }
}
