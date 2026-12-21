import AVPlayer, { Events } from '@libmedia/avplayer';
import {isTorrentSource} from '../delivery/torrentSource';
import type { MediaSourceDescriptor, MediaTrack, ExternalSubtitleDescriptor } from '../core/media';
import type { DiagnosticsStats, PlaybackState, PlaybackStatus } from '../core/playback-state';
import type { PlayerEngine, PlayerEngineEvents } from './PlayerEngine';
import { normalizePlaybackError } from './errors';
import { detectEnvironmentCapabilities } from './capabilities';
import {initialPlaybackState} from '../core/playback-state';

class MseAudioFallbackSignal extends Error {
  constructor() {
    super('MSE audio fallback');
  }
}

type RoutedSubtitlePlayer = { selectSubtitle(id: number, rendition: boolean): Promise<void> };

export class LibmediaEngine implements PlayerEngine {
  private readonly options:{wasmBaseUrl?:string};
  constructor(options:{wasmBaseUrl?:string}={}){this.options=options;}
  readonly id = 'libmedia';
  private player: AVPlayer | null = null;
  private forceDisableMse = false;
  private container: HTMLDivElement | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private lastViewport:{player:AVPlayer;width:number;height:number}|null=null;
  private resizeViewport = (): void => {
    if(!this.container||!this.player)return;
    const {clientWidth:width,clientHeight:height}=this.container;
    if(width>0&&height>0){
      if(this.lastViewport?.player===this.player&&this.lastViewport.width===width&&this.lastViewport.height===height)return;
      this.lastViewport={player:this.player,width,height};
      this.player.resize(width,height);
    }
  };
  private events: PlayerEngineEvents = {};
  private currentSource: MediaSourceDescriptor | null = null;
  private torrentInput?: import('../delivery/TorrentInput').TorrentInput;

  private isDestroyed = false;
  private nativeAudioGestureRequired=false;
  private needsAudioGesture():boolean{
    if(!this.player)return false;
    // MSE uses its media element for sound; the shared Web Audio context can
    // remain suspended even while MSE audio is audible.
    return this.player.isMSE()?this.nativeAudioGestureRequired:this.player.isSuspended();
  }
  private currentVolume = 1;
  private isMuted = false;
  private currentPlaybackRate = 1;
  private coverVideo=false;
  setAspectFit(cover:boolean):void{this.coverVideo=cover;this.player?.setRenderMode(cover?1:0);}
  private currentSubtitleDelay = 0;
  private isSubtitleEnabled = true;
  private loadedExternalSubtitles: ExternalSubtitleDescriptor[] = [];
  private adaptiveSubtitleIndexById = new Map<number, number>();
  private timelineOperations: Promise<void> = Promise.resolve();
  private sourceGeneration = 0;
  private playbackStatus:PlaybackStatus='idle';
  private progressTimer:ReturnType<typeof setInterval>|null=null;
  private lastProgressAt=0;
  private lastProgressTime=0;

  private emitState(partial:Partial<PlaybackState>):void {
    if(partial.status&&partial.status!==this.playbackStatus){
      this.playbackStatus=partial.status;
      if(partial.status==='playing'){
        this.lastProgressAt=performance.now();
        this.lastProgressTime=Number(this.player?.currentTime??0n);
      }
    }
    this.events.onStateChange?.(partial);
  }

  private inspectProgress(now=performance.now()):void {
    const player=this.player;
    if(!player||!['playing','buffering'].includes(this.playbackStatus))return;
    this.emitState({audioNeedsUserGesture:this.needsAudioGesture()});
    const status=player.getStatus();
    if(status===0||status===7){
      const dur=this.safeDurationSeconds(player);
      this.emitState({status:'ended',...(dur>0?{duration:dur,currentTime:dur}:{})});
      return;
    }
    if(status===8){this.emitState({status:'paused'});return;}
    if(status===9||status===10||this.needsAudioGesture()){
      this.lastProgressAt=now;this.lastProgressTime=Number(player.currentTime);return;
    }
    const time=Number(player.currentTime);
    const advancing=time>this.lastProgressTime;
    if(advancing||time<this.lastProgressTime)this.lastProgressAt=now;
    this.lastProgressTime=time;
    const stalled=now-this.lastProgressAt>=3000;
    this.emitState({
      ...(stalled?{status:'buffering' as const}:advancing?{status:'playing' as const}:{}),
      diagnostics:this.getDiagnostics(),
    });
  }

  private adaptiveAudio?:{player:AVPlayer;list:{lang:string;codec:string;bandwidth?:number}[];selectedIndex:number};
  private adaptiveAudioRequest=0;
  private async refreshAdaptiveAudio():Promise<void>{
    const player=this.player,generation=this.sourceGeneration;
    if(!player||typeof player.isHls!=='function'||(!player.isHls()&&!player.isDash()))return;
    const request=++this.adaptiveAudioRequest;
    const info=await player.getAudioList();
    if(this.player!==player||this.sourceGeneration!==generation||request!==this.adaptiveAudioRequest||!info?.list)return;
    this.adaptiveAudio=info.list.length?{player,...info}:undefined;this.extractTracks();
  }

  private adaptiveSubtitles?:{player:AVPlayer;list:{lang:string;codec:string}[];selectedIndex:number};
  private subtitleListRequest=0;
  private async refreshAdaptiveSubtitles():Promise<void>{
    const player=this.player,generation=this.sourceGeneration;
    if(!player||typeof player.isHls!=='function'||(!player.isHls()&&!player.isDash()))return;
    const request=++this.subtitleListRequest;
    const info=await player.getSubtitleList();
    if(this.player!==player||this.sourceGeneration!==generation||request!==this.subtitleListRequest||!info?.list)return;
    this.adaptiveSubtitles=info.list.length?{player,...info}:undefined;this.extractTracks();
  }

  private activeAudioTrackId: number | null = null;
  private activeSubtitleTrackId: number | null = null;
  private cachedTracks: { audio: MediaTrack[]; subtitle: MediaTrack[]; video: MediaTrack[] } = {
    audio: [],
    subtitle: [],
    video: [],
  };

  attach(container: HTMLDivElement): void {
    this.resizeObserver?.disconnect();
    this.container = container;
    if(typeof ResizeObserver!=='undefined'){
      this.resizeObserver = new ResizeObserver(this.resizeViewport);
      this.resizeObserver.observe(container);
    }
    if(typeof window!=='undefined')window.addEventListener('resize',this.resizeViewport);
    this.resizeViewport();
  }

  detach(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver=null;
    if(typeof window!=='undefined')window.removeEventListener('resize',this.resizeViewport);
    this.container = null;
  }

  setEventListeners(events: PlayerEngineEvents): void {
    this.events = events;
  }

  async load(source: MediaSourceDescriptor): Promise<void> {
    this.isSubtitleEnabled = true;
    this.loadedExternalSubtitles = [];
    await this.loadInternal(source, false);
  }

  private async loadInternal(
    source: MediaSourceDescriptor,
    disableMse: boolean,
    fallbackSelection?: {
      audioContainerIndex?: number;
      audioOrdinal?: number;
      subtitleExternalIndex?: number;
      subtitleContainerIndex?: number;
      subtitleOrdinal?: number;
    },
  ): Promise<void> {
    if(this.isDestroyed)throw new Error('Player engine has been destroyed');
    const generation=++this.sourceGeneration;
    const superseded=()=>generation!==this.sourceGeneration||this.isDestroyed;
    if (!this.container) {
      throw new Error('Cannot load media: player container is not attached');
    }

    // Clean up any previous player instance
    await this.cleanupPlayer();
    if(superseded())return;

    this.currentSource = source;
    this.forceDisableMse = disableMse;
    this.emitState({
      status: 'loading',
      currentTime: 0,
      duration: 0,
      buffered: 0,
      error: null,
      audioTracks: [],
      subtitleTracks: [],
      videoTracks: [],
      selectedAudioTrackId: null,
      selectedSubtitleTrackId: null,
      audioNeedsUserGesture: false,
      qualities:[],selectedQualityId:null,qualityChanging:false,
    });

    let createdPlayer: AVPlayer | null = null;
    // TorrentInput reports its failure via onError and then rejects open()/
    // read(); report the failure to the host only once.
    let torrentFailureReported = false;
    try {
      let input: Parameters<AVPlayer['load']>[0] = source.source;
      if (isTorrentSource(source.source, source.format)) {
        const {TorrentInput} = await import('../delivery/TorrentInput');
        if (superseded()) return;
        const torrent = this.torrentInput = new TorrentInput(source.source, source.torrent, undefined, undefined, (err) => {
          if (superseded() || torrentFailureReported) return;
          torrentFailureReported = true;
          const normalized = normalizePlaybackError(err);
          this.events.onError?.(normalized);
          this.emitState({ status: 'error', error: normalized });
        });
        await torrent.open();
        if (superseded()) {await torrent.stop(); return;}
        input = torrent;
      }
      const caps = detectEnvironmentCapabilities();

      createdPlayer = new AVPlayer({
        container: this.container,
        enableWebCodecs: caps.webCodecs,
        enableHardware: true,
        // In 1.3.1, non-shared-memory demux workers send serialized packets,
        // but SubtitleRender.pull() reads them as local memory pointers.
        // Disable that auxiliary-worker path; libmedia's shared-memory thread
        // pipelines remain available when the library supports them.
        enableWorker: false,
        enableAudioWorklet: caps.audioWorklet,
        wasmBaseUrl: this.options.wasmBaseUrl ?? 'https://cdn.jsdelivr.net/gh/zhaohappy/libmedia@1.3.1/dist',
        ...(disableMse ? { checkUseMSE: () => false } : {}),
      });
      if (superseded()) {
        await this.destroyPlayerOnce(createdPlayer);
        return;
      }
      this.player = createdPlayer;

      this.setupPlayerEvents(generation);
      this.player.setRenderMode(this.coverVideo?1:0);

      // Configure load options
      const loadOptions: Record<string, unknown> = {};
      if(source.networkRetryCount!=null)loadOptions.ioLoaderOptions={retryCount:source.networkRetryCount};

      if (source.format && !this.torrentInput) {
        // Libmedia selects its HLS loader using the extension, including for
        // prepared blob URLs which no longer have a .m3u8 pathname.
        loadOptions.ext = /^(hls|mpegurl)$/i.test(source.format) ? 'm3u8' : source.format;
      }

      if (source.headers && Object.keys(source.headers).length > 0) {
        loadOptions.http = {
          headers: source.headers,
        };
      }

      if (source.externalSubtitles && source.externalSubtitles.length > 0) {
        loadOptions.externalSubtitles = source.externalSubtitles.map((s) => ({
          source: s.source,
          lang: s.lang,
          title: s.title,
        }));
      }

      // Load media source
      await this.player.load(input, loadOptions);
      if(superseded()) {
        await this.cleanupFailedPlayer(createdPlayer);
        return;
      }

      // Restore volume & rate before playback starts.
      this.player.setVolume(this.isMuted ? 0 : this.currentVolume);
      this.player.setPlaybackRate(this.currentPlaybackRate);

      // Default streams and renderers must exist before switching tracks.
      await this.startPlayback(true);
      if(superseded()) {
        await this.cleanupFailedPlayer(createdPlayer);
        return;
      }
      // MSE creates its media element inside play(), so re-apply after start.
      this.player.setVolume(this.isMuted ? 0 : this.currentVolume);
      this.player.setPlaybackRate(this.currentPlaybackRate);
      this.player.setRenderMode(this.coverVideo ? 1 : 0);
      this.resizeViewport();

      if (source.startPosition && source.startPosition > 0) {
        await this.seek(source.startPosition);
        if(superseded()) {
          await this.cleanupFailedPlayer(createdPlayer);
          return;
        }
      }

      // Respect initial audio track request (resolving newly allocated IDs on MSE fallback)
      let targetAudioId = typeof source.audioTrackId === 'number' ? source.audioTrackId : undefined;
      if (fallbackSelection && this.cachedTracks.audio.length > 0) {
        const byIndex = fallbackSelection.audioContainerIndex !== undefined
          ? this.cachedTracks.audio.find((t) => t.index === fallbackSelection.audioContainerIndex)
          : undefined;
        const byOrdinal = fallbackSelection.audioOrdinal !== undefined
          ? this.cachedTracks.audio[fallbackSelection.audioOrdinal]
          : undefined;
        targetAudioId = byIndex?.id ?? byOrdinal?.id ?? targetAudioId;
      }
      if (typeof targetAudioId === 'number') {
        try {
          await this.selectAudioTrack(targetAudioId);
          if(superseded()) return;
        } catch {
          // Ignore track switch error on load
        }
      }

      // Respect initial subtitle track request (resolving newly allocated IDs on MSE fallback)
      let targetSubtitleId = typeof source.subtitleTrackId === 'number' ? source.subtitleTrackId : undefined;
      if (fallbackSelection && this.cachedTracks.subtitle.length > 0) {
        if (fallbackSelection.subtitleExternalIndex !== undefined) {
          const extList = (this.player.getExternalSubtitle() as { streamId?: number }[]) || [];
          const extEntry = extList[fallbackSelection.subtitleExternalIndex];
          if (extEntry?.streamId !== undefined) {
            targetSubtitleId = extEntry.streamId;
          }
        } else if (fallbackSelection.subtitleContainerIndex !== undefined || fallbackSelection.subtitleOrdinal !== undefined) {
          const embedded = this.cachedTracks.subtitle.filter((t) => !t.external);
          const byIndex = fallbackSelection.subtitleContainerIndex !== undefined
            ? embedded.find((t) => t.index === fallbackSelection.subtitleContainerIndex)
            : undefined;
          const byOrdinal = fallbackSelection.subtitleOrdinal !== undefined
            ? embedded[fallbackSelection.subtitleOrdinal]
            : undefined;
          targetSubtitleId = byIndex?.id ?? byOrdinal?.id ?? targetSubtitleId;
        }
      }
      if (typeof targetSubtitleId === 'number') {
        try {
          await this.selectSubtitleTrack(targetSubtitleId);
          if(superseded()) return;
        } catch {
          // Ignore track switch error on load
        }
      }

      // Enabling again would clear the subtitle queue that play() just filled.
      if (!this.isSubtitleEnabled) this.player.setSubtitleEnable(false);
      this.applySubtitleDelay();
    } catch (err) {
      if(superseded()) {
        await this.cleanupFailedPlayer(createdPlayer);
        return;
      }
      await this.torrentInput?.stop(); this.torrentInput=undefined;
      if (!torrentFailureReported) {
        torrentFailureReported = true;
        const normalizedError = normalizePlaybackError(err);
        this.events.onError?.(normalizedError);
        this.emitState({
          status: 'error',
          error: normalizedError,
        });
      }
      await this.cleanupFailedPlayer(createdPlayer);
      throw err;
    }
  }

  private async cleanupFailedPlayer(player: AVPlayer | null): Promise<void> {
    if (this.player === player || !player) {
      if (this.progressTimer !== null) {
        clearInterval(this.progressTimer);
        this.progressTimer = null;
      }
    }
    if (player) {
      // Detach before destroy(): its STOPPED event must not turn a load
      // failure into 'ended' (which hosts treat as EOF / auto-advance).
      if (this.player === player) {
        this.player = null;
        this.adaptiveAudio = undefined;
        this.adaptiveSubtitles = undefined;
        this.adaptiveSubtitleIndexById.clear();
        this.activeAudioTrackId = null;
        this.activeSubtitleTrackId = null;
        this.cachedTracks = { audio: [], subtitle: [], video: [] };
      }
      await this.destroyPlayerOnce(player);
    }
  }

  async play(): Promise<void> {
    await this.startPlayback(false);
  }

  private async startPlayback(rethrow: boolean): Promise<void> {
    await this.runTimelineOperation(async (player) => {
      if (player.isSuspended()) await player.resume();
      try {
        await player.play();
        player.setVolume(this.isMuted ? 0 : this.currentVolume);
        player.setPlaybackRate(this.currentPlaybackRate);
        player.setRenderMode(this.coverVideo ? 1 : 0);
        if (!this.isSubtitleEnabled) player.setSubtitleEnable(false);
        this.extractTracks();
        void this.refreshQualities().catch(()=>{});
        void this.refreshAdaptiveAudio().catch(()=>{});
        void this.refreshAdaptiveSubtitles().catch(()=>{});
        this.emitState({
          status: 'playing',
          audioNeedsUserGesture: this.needsAudioGesture(),
          diagnostics: this.getDiagnostics(),
        });
      } catch (err) {
        this.emitState({ status: 'error' });
        throw err;
      }
    }, { rethrow });
  }

  async unload(): Promise<void> {
    const generation=++this.sourceGeneration;
    await this.cleanupPlayer();
    if(generation!==this.sourceGeneration)return;
    this.currentSource=null;
    this.emitState({...initialPlaybackState,volume:this.currentVolume,isMuted:this.isMuted,playbackRate:this.currentPlaybackRate,subtitleEnabled:this.isSubtitleEnabled,subtitleDelay:this.currentSubtitleDelay});
  }

  async resumeAudio(): Promise<void> {
    if (!this.player) return;
    try {
      const player=this.player;
      await player.resume();
      // resume() races the browser operation against a 100ms timer. Give the
      // actual context state time to settle instead of requiring another click.
      if(!player.isMSE())for(let attempt=0;attempt<20&&player.isSuspended()&&this.player===player;attempt++)await new Promise(resolve=>setTimeout(resolve,50));
      if(this.player!==player)return;
      this.nativeAudioGestureRequired=false;
      this.emitState({ audioNeedsUserGesture: this.needsAudioGesture() });
    } catch (err) {
      const error = normalizePlaybackError(err);
      this.events.onError?.(error);
      this.emitState({ error });
    }
  }

  async pause(): Promise<void> {
    await this.runTimelineOperation(async (player) => {
      await player.pause();
      this.emitState({ status: player.getStatus() === 8 ? 'paused' : 'playing' });
    });
  }

  async seek(seconds: number): Promise<void> {
    if (!Number.isFinite(seconds)) return;
    await this.runTimelineOperation(async (player) => {
      const wasPaused = player.getStatus() === 8; // AVPlayerStatus.PAUSED
      this.emitState({ status: 'seeking', error: null });
      const ms = BigInt(Math.max(0, Math.floor(seconds * 1000)));
      await player.seek(ms);
      // AVPlayer's seek restarts subtitle rendering, including when disabled.
      if (!this.isSubtitleEnabled) player.setSubtitleEnable(false);
      this.emitState({
        status: wasPaused ? 'paused' : 'playing',
        currentTime: Number(player.currentTime) / 1000,
        diagnostics: this.getDiagnostics(),
      });
    });
  }

  setVolume(volume: number): void {
    this.currentVolume = Math.max(0, Math.min(volume, 2));
    if (!this.isMuted && this.player) {
      this.player.setVolume(this.currentVolume);
    }
    this.emitState({
      volume: this.currentVolume,
      isMuted: this.isMuted,
    });
  }

  setMuted(muted: boolean): void {
    this.isMuted = muted;
    if (this.player) {
      this.player.setVolume(muted ? 0 : this.currentVolume);
    }
    this.emitState({
      isMuted: muted,
      volume: this.currentVolume,
    });
  }

  setPlaybackRate(rate: number): void {
    if (!Number.isFinite(rate) || this.player?.isLive()) return;
    const clamped = Math.max(0.5, Math.min(2, rate));
    this.currentPlaybackRate = clamped;
    if (this.player) {
      this.player.setPlaybackRate(clamped);
    }
    this.emitState({ playbackRate: clamped });
  }

  private async refreshQualities():Promise<void>{
    const player=this.player,generation=this.sourceGeneration;
    if(!player||typeof player.isHls!=='function'||(!player.isHls()&&!player.isDash()))return;
    const info=await player.getVideoList();
    if(this.player!==player||this.sourceGeneration!==generation||!info)return;
    this.emitState({qualities:info.list.map((entry,id)=>({id,label:entry.height?`${entry.height}p`:entry.width?`${entry.width}px`:`Quality ${id+1}`,width:entry.width,height:entry.height,bandwidth:entry.bandwidth,frameRate:entry.frameRate,codec:entry.codec})),selectedQualityId:info.selectedIndex>=0?info.selectedIndex:null});
  }

  async selectQuality(id:number):Promise<void>{
    await this.runTimelineOperation(async player=>{
      const info=await player.getVideoList();
      if(!Number.isInteger(id)||!info?.list[id])throw new Error('Video quality is unavailable');
      if(info.selectedIndex===id)return;
      this.emitState({qualityChanging:true});
      try{await player.selectVideo(id,player.isLive());await this.refreshQualities();}
      finally{this.emitState({qualityChanging:false});}
    },{recoverableError:true});
  }

  async selectAudioTrack(trackId: number): Promise<void> {
    let mseFallback: {
      position: number;
      isLive: boolean;
      wasPaused: boolean;
      subtitleId: number | null;
      subtitleEnabled: boolean;
      audioContainerIndex?: number;
      audioOrdinal?: number;
      subtitleExternalIndex?: number;
      subtitleContainerIndex?: number;
      subtitleOrdinal?: number;
    } | null = null;

    await this.runTimelineOperation(async (player) => {
      if(typeof player.isHls==='function'&&(player.isHls()||player.isDash())){
        const info=await player.getAudioList();
        if(!info?.list?.length){
          if(player.getSelectedAudioStreamId()===trackId)return;
          throw new Error('This HLS source has no selectable audio renditions.');
        }
        if(!Number.isInteger(trackId)||!info.list[trackId])throw new Error(`Audio rendition ${trackId} is unavailable`);
        if(info.selectedIndex!==trackId){
          // Smooth switching waits for a future segment boundary and may not
          // complete while a VOD source is starved or paused. Libmedia's
          // immediate VOD path seeks/reconnects the rendition at current time.
          this.emitState({status:'buffering',error:null});
          try{await player.selectAudio(trackId,player.isLive());}
          finally{if(this.player===player)this.emitState({status:player.getStatus()===8?'paused':'playing'});}
        }
        await this.refreshAdaptiveAudio();this.applySubtitleDelay(player);
        if(this.adaptiveAudio?.selectedIndex!==trackId)throw new Error(`Audio rendition ${trackId} was not selected by libmedia`);
        return;
      }
      if (![6, 8, 9].includes(player.getStatus())) {
        throw new Error('Playback is not ready to switch audio tracks');
      }
      if (player.getSelectedAudioStreamId() === trackId) return;
      const audioOrdinal = this.cachedTracks.audio.findIndex((track) => track.id === trackId);
      if (audioOrdinal < 0) {
        throw new Error(`Audio track ${trackId} is unavailable`);
      }
      const audioContainerIndex = this.cachedTracks.audio[audioOrdinal].index;
      const wasPaused = player.getStatus() === 8;
      const isLive = player.isLive();
      const resumePosition = Number(player.currentTime) / 1000;
      const activeSubId = this.isSubtitleEnabled ? this.activeSubtitleTrackId : null;
      const subtitleEnabled = this.isSubtitleEnabled;
      const extList = (player.getExternalSubtitle() as { streamId?: number }[]) || [];
      const subtitleExternalIndex = activeSubId != null
        ? extList.findIndex((entry) => entry.streamId === activeSubId)
        : -1;
      const embeddedSubs = this.cachedTracks.subtitle.filter((track) => !track.external);
      const subtitleOrdinal = subtitleExternalIndex < 0 && activeSubId != null
        ? embeddedSubs.findIndex((track) => track.id === activeSubId)
        : -1;
      const subtitleContainerIndex = subtitleOrdinal >= 0 ? embeddedSubs[subtitleOrdinal].index : undefined;
      await this.changeTrackAtCurrentTime(player, this.sourceGeneration, async () => {
        try {
          await player.selectAudio(trackId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (
            player.isMSE() &&
            !this.forceDisableMse &&
            this.currentSource &&
            /not support mse|switch stream in mse/i.test(message)
          ) {
            mseFallback = {
              position: resumePosition,
              isLive,
              wasPaused,
              subtitleId: activeSubId,
              subtitleEnabled,
              audioContainerIndex,
              audioOrdinal,
              subtitleExternalIndex: subtitleExternalIndex >= 0 ? subtitleExternalIndex : undefined,
              subtitleContainerIndex,
              subtitleOrdinal: subtitleOrdinal >= 0 ? subtitleOrdinal : undefined,
            };
            throw new MseAudioFallbackSignal();
          }
          throw err;
        }
        if (player.getSelectedAudioStreamId() !== trackId) {
          throw new Error(`Audio track ${trackId} was not selected by libmedia`);
        }
      });
    }, { recoverableError: true });

    if (mseFallback !== null && this.currentSource && !this.isDestroyed) {
      const fallback = mseFallback as {
        position: number;
        isLive: boolean;
        wasPaused: boolean;
        subtitleId: number | null;
        subtitleEnabled: boolean;
        audioContainerIndex?: number;
        audioOrdinal?: number;
        subtitleExternalIndex?: number;
        subtitleContainerIndex?: number;
        subtitleOrdinal?: number;
      };
      const mergedSubtitles = [
        ...(this.currentSource.externalSubtitles || []),
        ...this.loadedExternalSubtitles.filter(
          (entry) => !(this.currentSource?.externalSubtitles || []).some((existing) => existing.source === entry.source),
        ),
      ];
      await this.loadInternal(
        {
          ...this.currentSource,
          externalSubtitles: mergedSubtitles.length > 0 ? mergedSubtitles : undefined,
          startPosition: !fallback.isLive && fallback.position > 0 ? fallback.position : undefined,
          audioTrackId: trackId,
          subtitleTrackId: fallback.subtitleEnabled && fallback.subtitleId != null ? fallback.subtitleId : undefined,
        },
        true,
        {
          audioContainerIndex: fallback.audioContainerIndex,
          audioOrdinal: fallback.audioOrdinal,
          subtitleExternalIndex: fallback.subtitleExternalIndex,
          subtitleContainerIndex: fallback.subtitleContainerIndex,
          subtitleOrdinal: fallback.subtitleOrdinal,
        },
      );
      if (!fallback.subtitleEnabled && this.player) {
        await this.setSubtitleEnabled(false);
      }
      if (fallback.wasPaused && this.player) {
        await this.pause();
      }
    }
  }

  // Patched libmedia (scripts/patch-libmedia.mjs) takes an explicit route flag:
  // true = HLS/DASH rendition index, false = demux/external stream ID. Without
  // it, a rendition index equal to an external stream ID selects the file.
  private selectSubtitleRendition(player: AVPlayer, index: number): Promise<void> {
    return (player as unknown as RoutedSubtitlePlayer).selectSubtitle(index, true);
  }

  private selectSubtitleStream(player: AVPlayer, streamId: number): Promise<void> {
    return (player as unknown as RoutedSubtitlePlayer).selectSubtitle(streamId, false);
  }

  private async selectSubtitleTrackNow(player: AVPlayer, generation: number, trackId: number): Promise<void> {
    if (trackId < 0) {
      player.setSubtitleEnable(false);
      this.isSubtitleEnabled = false;
    } else if (this.adaptiveSubtitleIndexById.has(trackId) && typeof player.isHls === 'function' && (player.isHls() || player.isDash())) {
      const index = this.adaptiveSubtitleIndexById.get(trackId)!;
      const info = await player.getSubtitleList();
      if (!info?.list?.[index]) {
        await this.refreshAdaptiveSubtitles();
        throw new Error('Subtitle rendition list changed. Select the language again.');
      }
      const selectedExternal = (player.getExternalSubtitle() as { streamId?: number }[]).some(track => track.streamId === player.getSelectedSubtitleStreamId());
      if (selectedExternal || info.selectedIndex !== index) await this.selectSubtitleRendition(player, index);
      if (!this.isSubtitleEnabled) player.setSubtitleEnable(true);
      this.isSubtitleEnabled = true;
      await this.refreshAdaptiveSubtitles();
      if (this.adaptiveSubtitles?.selectedIndex !== index) throw new Error(`Subtitle rendition ${index} was not selected by libmedia`);
    } else if ((player.getExternalSubtitle() as { streamId?: number }[]).some(track => track.streamId === trackId)) {
      // Libmedia switches the external demux task and seeks it to the active
      // clock itself. A full A/V seek here is unnecessary and disruptive.
      if (player.getSelectedSubtitleStreamId() !== trackId) await this.selectSubtitleStream(player, trackId);
      if (player.getSelectedSubtitleStreamId() !== trackId) throw new Error(`External subtitle track ${trackId} was not selected by libmedia`);
      if (!this.isSubtitleEnabled) player.setSubtitleEnable(true);
      this.isSubtitleEnabled = true;
      this.applySubtitleDelay(player);
    } else if (typeof player.isHls === 'function' && (player.isHls() || player.isDash())) {
      // The loader list can arrive after the initial demuxed tracks. Resolve
      // against the current playlist rather than treating stream IDs as indices.
      const previous = this.cachedTracks.subtitle.find(track => track.id === trackId);
      const wasRendition = this.adaptiveSubtitles?.player === player;
      const info = await player.getSubtitleList();
      if (!info?.list?.length) {
        if (player.getSelectedSubtitleStreamId() === trackId) {
          if (!this.isSubtitleEnabled) player.setSubtitleEnable(true);
          this.isSubtitleEnabled = true;
        } else throw new Error('This HLS source has no selectable subtitle renditions; the requested track is not a registered external subtitle.');
      } else {
        let index = wasRendition ? trackId : -1;
        if (!wasRendition && previous?.language) {
          const matches = info.list.map((entry, id) => ({ entry, id })).filter(({ entry }) => entry.lang.toLowerCase() === previous.language!.toLowerCase());
          if (matches.length === 1) index = matches[0].id;
        }
        if (!Number.isInteger(index) || !info.list[index]) {
          await this.refreshAdaptiveSubtitles();
          throw new Error('Subtitle rendition list changed. Select the language again.');
        }
        if (info.selectedIndex !== index) await this.selectSubtitleRendition(player, index);
        if (!this.isSubtitleEnabled) player.setSubtitleEnable(true);
        this.isSubtitleEnabled = true;
        await this.refreshAdaptiveSubtitles();
        if (this.adaptiveSubtitles?.selectedIndex !== index) throw new Error(`Subtitle rendition ${index} was not selected by libmedia`);
      }
    } else {
      if (![6, 8, 9].includes(player.getStatus())) {
        throw new Error('Playback is not ready to switch subtitle tracks');
      }
      const track = this.cachedTracks.subtitle.find((entry) => entry.id === trackId);
      if (!track) throw new Error(`Subtitle track ${trackId} is unavailable`);
      if (player.getSelectedSubtitleStreamId() === trackId) {
        if (!this.isSubtitleEnabled) player.setSubtitleEnable(true);
        this.isSubtitleEnabled = true; this.extractTracks(); this.emitState({ subtitleEnabled: true }); return;
      }
      await this.changeTrackAtCurrentTime(player, generation, async () => {
        await player.selectSubtitle(trackId);
        if (player.getSelectedSubtitleStreamId() !== trackId) {
          throw new Error(`Subtitle track ${trackId} (codec ${track.codec ?? 'unknown'}) could not be selected; libmedia did not confirm the track change`);
        }
        this.isSubtitleEnabled = true;
      });
    }
    this.extractTracks();
    void this.refreshQualities().catch(() => {});
    void this.refreshAdaptiveAudio().catch(() => {});
    void this.refreshAdaptiveSubtitles().catch(() => {});
    this.applySubtitleDelay(player);
    this.emitState({ subtitleEnabled: this.isSubtitleEnabled });
  }

  async selectSubtitleTrack(trackId: number): Promise<void> {
    const generation = this.sourceGeneration;
    await this.runTimelineOperation(async (player) => {
      await this.selectSubtitleTrackNow(player, generation, trackId);
    }, { recoverableError: true });
  }

  async setSubtitleEnabled(enabled: boolean): Promise<void> {
    if (!enabled) {
      await this.selectSubtitleTrack(-1);
    } else {
      const player = this.player;
      const streamId = player?.getSelectedSubtitleStreamId() ?? -1;
      const externalSelected = !!player && (player.getExternalSubtitle() as { streamId?: number }[]).some(track => track.streamId === streamId);
      let id = streamId;
      if (!externalSelected && this.adaptiveSubtitles?.player === player) {
        // Rendition indices map to track IDs (colliding indices are offset).
        const index = this.adaptiveSubtitles!.selectedIndex;
        id = [...this.adaptiveSubtitleIndexById].find(([, value]) => value === index)?.[0] ?? -1;
      }
      const trackId = id >= 0 ? id : this.cachedTracks.subtitle[0]?.id;
      if (trackId != null) await this.selectSubtitleTrack(trackId);
    }
  }

  private subtitleTimelineOffset(player=this.player):number{
    try{
      if(!player||typeof player.isHls!=='function'||!player.isHls())return 0;
      const external=(player.getExternalSubtitle() as {streamId?:number}[]).some(track=>track.streamId===player.getSelectedSubtitleStreamId());
      if(!external)return 0;
      const streams=player.getStreams();
      const selected=streams.find(stream=>stream.id===player.getSelectedAudioStreamId())||streams.find(stream=>stream.id===player.getSelectedVideoStreamId());
      const start=selected?.startTime,base=selected?.timeBase;
      if(start==null||start===-9223372036854775808n||!base?.den)return 0;
      const seconds=Number(start)*base.num/base.den;
      return Number.isFinite(seconds)?seconds:0;
    }catch{
      return 0;
    }
  }

  private applySubtitleDelay(player=this.player):void{
    if(player)player.setSubtitleDelay(Math.round((this.currentSubtitleDelay+this.subtitleTimelineOffset(player))*1000));
  }

  setSubtitleDelay(seconds: number): void {
    this.currentSubtitleDelay = seconds;
    if (this.player) {
      this.applySubtitleDelay();
    }
    this.emitState({ subtitleDelay: seconds });
  }

  async loadExternalSubtitle(subtitle: ExternalSubtitleDescriptor): Promise<number> {
    if (!this.player) {
      throw new Error('Player is not initialized');
    }
    const generation = this.sourceGeneration;
    let addedId = -1;
    await this.runTimelineOperation(async (player) => {
      const existingIds = new Set(player.getStreams().map((stream) => stream.id));
      const result = await player.loadExternalSubtitle({
        source: subtitle.source,
        lang: subtitle.lang,
        title: subtitle.title,
      });
      if (this.player !== player || this.isDestroyed || generation !== this.sourceGeneration) return;
      // AVPlayer 1.3.1 returns a status (0), not the appended stream's ID.
      if (result < 0) throw new Error(`External subtitle load failed (${result})`);
      const stream = player.getStreams().find((entry) =>
        !existingIds.has(entry.id) && entry.mediaType.toLowerCase() === 'subtitle');
      if (!stream) throw new Error('No new subtitle track was added; the subtitle may already be loaded');
      this.loadedExternalSubtitles.push(subtitle);
      addedId = stream.id;
      this.extractTracks();
      await this.selectSubtitleTrackNow(player, generation, stream.id);
    }, { rethrow: true });
    if (addedId < 0) throw new Error('Player source changed while loading external subtitle');
    return addedId;
  }

  getAudioTracks(): MediaTrack[] {
    return this.cachedTracks.audio;
  }

  getSubtitleTracks(): MediaTrack[] {
    return this.cachedTracks.subtitle;
  }

  /**
   * Current stream IDs of loaded external subtitle files, keyed by the source
   * value passed in. IDs change when the engine reloads (e.g. MSE fallback).
   */
  getExternalSubtitleIds(): { source: ExternalSubtitleDescriptor['source']; id: number }[] {
    const player = this.player;
    if (!player) return [];
    try {
      return (player.getExternalSubtitle() as { source?: ExternalSubtitleDescriptor['source']; streamId?: number }[])
        .filter(track => track.source !== undefined && typeof track.streamId === 'number' && track.streamId >= 0)
        .map(track => ({ source: track.source!, id: track.streamId! }));
    } catch {
      return [];
    }
  }

  getVideoTracks(): MediaTrack[] {
    return this.cachedTracks.video;
  }

  private safeDurationSeconds(player: AVPlayer | null = this.player): number {
    if (!player) return 0;
    try {
      const durationMs = Number(player.getDuration());
      return durationMs > 0 && Number.isFinite(durationMs) ? durationMs / 1000 : 0;
    } catch {
      return 0;
    }
  }

  getDiagnostics(): DiagnosticsStats {
    if (!this.player) {
      return {
        currentTime: 0,
        duration: 0,
        buffered: 0,
        decoderPath: 'unknown',
        isHardwareAccelerated: null,
      };
    }

    const duration = this.safeDurationSeconds(this.player);
    let currentTime = 0;
    try {
      const currentMs = Number(this.player.currentTime);
      currentTime = currentMs > 0 && Number.isFinite(currentMs) ? currentMs / 1000 : 0;
    } catch {
      currentTime = 0;
    }

    let decoderPath: DiagnosticsStats['decoderPath'] = 'unknown';
    try {
      if (this.player.isMSE()) {
        decoderPath = 'mse';
      }
    } catch {
      decoderPath = 'unknown';
    }

    let statsObj: ReturnType<AVPlayer['getStats']> | null = null;
    try {
      statsObj = this.player.getStats();
    } catch {
      statsObj = null;
    }

    // Video stream info
    const activeVideo = this.cachedTracks.video.find((v) => v.selected) || this.cachedTracks.video[0];
    const activeAudio = this.cachedTracks.audio.find((a) => a.selected) || this.cachedTracks.audio[0];

    const resolution = activeVideo?.width && activeVideo?.height
      ? `${activeVideo.width}x${activeVideo.height}`
      : undefined;
    const count = (value: number | bigint | undefined): number | undefined =>
      value == null ? undefined : Number(value);
    const audioTime = activeAudio && statsObj?.audioCurrentTime != null
      && statsObj.audioCurrentTime >= 0n ? Number(statsObj.audioCurrentTime) : undefined;
    const videoTime = activeVideo && statsObj?.videoCurrentTime != null
      && statsObj.videoCurrentTime >= 0n ? Number(statsObj.videoCurrentTime) : undefined;

    let streamStartTimes: DiagnosticsStats['streamStartTimes'] = [];
    try {
      const streams = this.player.getStreams();
      if (Array.isArray(streams)) {
        streamStartTimes = streams.filter(stream => ['audio', 'video', 'subtitle'].includes(stream.mediaType.toLowerCase())).map(stream => {
          const value = stream.startTime;
          const seconds = value == null || value === -9223372036854775808n || !stream.timeBase?.den ? null : Number(value) * stream.timeBase.num / stream.timeBase.den;
          return { type: stream.mediaType.toLowerCase(), id: stream.id, startSeconds: seconds != null && Number.isFinite(seconds) ? seconds : null };
        });
      }
    } catch {
      streamStartTimes = [];
    }

    let externalSubtitleSelected = false;
    try {
      const selectedSubtitleId = this.player.getSelectedSubtitleStreamId();
      externalSubtitleSelected = (this.player.getExternalSubtitle() as { streamId?: number }[]).some(track => track.streamId === selectedSubtitleId);
    } catch {
      externalSubtitleSelected = false;
    }
    return {
      streamStartTimes,externalSubtitleSelected,subtitleDelaySeconds:this.currentSubtitleDelay,subtitleTimelineOffsetSeconds:this.subtitleTimelineOffset(),
      currentTime,
      duration,
      buffered: 0, // No buffered-range measurement is currently integrated.
      decoderPath,
      // Truthful: WebCodecs hardware decoding is not guaranteed by API existence alone
      isHardwareAccelerated: null,
      videoCodec: statsObj?.videocodec || activeVideo?.codec,
      audioCodec: statsObj?.audiocodec || activeAudio?.codec,
      resolution,
      audioChannels: activeAudio?.channels,
      audioSampleRate: activeAudio?.sampleRate,
      videoFrameDecodeCount: count(statsObj?.videoFrameDecodeCount),
      videoFrameDropCount: count(statsObj?.videoFrameDropCount),
      videoFrameRenderCount: count(statsObj?.videoFrameRenderCount),
      videoDecodeFramerate: count(statsObj?.videoDecodeFramerate),
      videoRenderFramerate: count(statsObj?.videoRenderFramerate),
      videoEncodeFramerate: count(statsObj?.videoEncodeFramerate),
      videoPacketQueueLength: count(statsObj?.videoPacketQueueLength),
      audioPacketQueueLength: count(statsObj?.audioPacketQueueLength),
      bufferReceiveBytes: count(statsObj?.bufferReceiveBytes),
      videoStutter: count(statsObj?.videoStutter),
      audioStutter: count(statsObj?.audioStutter),
      videoFrameDecodeIntervalMax: count(statsObj?.videoFrameDecodeIntervalMax),
      audioFrameDecodeCount: count(statsObj?.audioFrameDecodeCount),
      audioFrameRenderCount: count(statsObj?.audioFrameRenderCount),
      audioDecodeErrorPacketCount: count(statsObj?.audioDecodeErrorPacketCount),
      audioCurrentTime: audioTime == null ? undefined : audioTime / 1000,
      videoCurrentTime: videoTime == null ? undefined : videoTime / 1000,
      avSyncDiffMs: audioTime != null && videoTime != null ? videoTime - audioTime : null,
    };
  }

  getCurrentSource(): MediaSourceDescriptor | null {
    return this.currentSource;
  }

  getSubtitleDelay(): number {
    return this.currentSubtitleDelay;
  }

  async destroy(): Promise<void> {
    if (this.isDestroyed) return;
    this.isDestroyed = true;
    this.sourceGeneration++;
    this.detach();
    await this.cleanupPlayer();
    this.events = {};
  }

  // Players being destroyed are retired first: libmedia fires STOPPED (and
  // possibly other events) from destroy(), which must not reach the host.
  private retiredPlayers=new WeakSet<AVPlayer>();
  private async destroyPlayerOnce(player:AVPlayer):Promise<void>{
    if(this.retiredPlayers.has(player))return;
    this.retiredPlayers.add(player);
    try{await player.destroy();}catch{/* Player may already be stopped */}
  }

  // Upper bound for waiting on queued libmedia calls before destroying.
  static cleanupWaitMs=3000;
  private async cleanupPlayer(): Promise<void> {
    const torrent=this.torrentInput;this.torrentInput=undefined;
    await torrent?.stop();
    if(this.progressTimer!==null){clearInterval(this.progressTimer);this.progressTimer=null;}
    // A hung libmedia call must not block teardown indefinitely.
    let timer:ReturnType<typeof setTimeout>|undefined;
    await Promise.race([this.timelineOperations,new Promise<void>(resolve=>{timer=setTimeout(resolve,LibmediaEngine.cleanupWaitMs);})]);
    clearTimeout(timer);
    const player=this.player;
    if (player) await this.destroyPlayerOnce(player);
    if(this.player!==player)return;
    this.player=null;this.forceDisableMse=false;this.nativeAudioGestureRequired=false;
    this.adaptiveAudio=undefined;this.adaptiveSubtitles=undefined;
    this.adaptiveSubtitleIndexById.clear();
    this.activeAudioTrackId = null;
    this.activeSubtitleTrackId = null;
    this.cachedTracks = { audio: [], subtitle: [], video: [] };
  }

  private setupPlayerEvents(generation:number): void {
    if (!this.player) return;
    const player=this.player;
    const current=()=>this.player===player&&generation===this.sourceGeneration&&!this.isDestroyed&&!this.retiredPlayers.has(player);
    this.progressTimer=setInterval(()=>{if(current())this.inspectProgress();},1000);

    this.player.on(Events.LOADING, () => {
      if(!current())return;
      this.emitState({ status: 'loading' });
    });

    this.player.on(Events.LOADED, () => {
      if(!current())return;
      this.emitState({
        status: 'loaded',
        duration: this.safeDurationSeconds(player),
      });
    });

    this.player.on(Events.PLAYING, () => {
      if(!current())return;
      this.extractTracks();
      void this.refreshQualities().catch(()=>{});
      void this.refreshAdaptiveAudio().catch(()=>{});
      void this.refreshAdaptiveSubtitles().catch(()=>{});
      this.emitState({
        status: 'playing',
        audioNeedsUserGesture: this.needsAudioGesture(),
      });
    });

    this.player.on(Events.RESUME, () => {
      if(!current())return;
      if(player.isMSE())this.nativeAudioGestureRequired=true;
      this.emitState({ audioNeedsUserGesture: this.needsAudioGesture() });
    });

    this.player.on(Events.AUDIO_CONTEXT_RUNNING, () => {
      if(!current())return;
      this.emitState({ audioNeedsUserGesture: false });
    });

    this.player.on(Events.PAUSED, () => {
      if(!current())return;
      this.emitState({ status: 'paused' });
    });

    this.player.on(Events.ENDED, () => {
      if(!current())return;
      const dur=this.safeDurationSeconds(player);
      this.emitState({ status: 'ended', ...(dur>0?{duration:dur,currentTime:dur}:{}) });
    });

    this.player.on(Events.STOPPED,()=>{if(current())this.emitState({status:'ended'});});
    this.player.on(Events.TIMEOUT,()=>{
      if(current()&&['playing','buffering'].includes(this.playbackStatus))this.emitState({status:'buffering'});
    });

    this.player.on(Events.TIME, (pts: bigint) => {
      if(!current())return;
      const curSec = Number(pts) / 1000;
      const durSec = this.safeDurationSeconds(player);
      this.events.onTimeUpdate?.(curSec, durSec);
      this.emitState({
        currentTime: curSec,
        duration: durSec,
        diagnostics: this.getDiagnostics(),
      });
    });

    this.player.on(Events.STREAM_UPDATE, () => {
      if(!current())return;
      this.extractTracks();
      void this.refreshQualities().catch(()=>{});
      void this.refreshAdaptiveAudio().catch(()=>{});
      void this.refreshAdaptiveSubtitles().catch(()=>{});
    });

    this.player.on(Events.CHANGED, () => {
      if(!current())return;
      this.extractTracks();
      void this.refreshQualities().catch(()=>{});
      void this.refreshAdaptiveAudio().catch(()=>{});
      void this.refreshAdaptiveSubtitles().catch(()=>{});
    });

    this.player.on(Events.ERROR, (error: Error) => {
      if(!current())return;
      const normalized = normalizePlaybackError(error);
      this.events.onError?.(normalized);
      this.emitState({
        status: 'error',
        error: normalized,
      });
    });
  }

  private extractTracks(): void {
    if (!this.player) return;

    try {
      const streams = this.player.getStreams();
      if (!Array.isArray(streams)) return;

      const activeAudioId = this.player.getSelectedAudioStreamId();
      const activeSubtitleId = this.player.getSelectedSubtitleStreamId();
      const activeVideoId = this.player.getSelectedVideoStreamId();
      let externalIds = new Set<number | undefined>();
      try {
        externalIds = new Set((this.player.getExternalSubtitle() as { streamId?: number }[]).map(track => track.streamId));
      } catch {
        externalIds = new Set();
      }

      this.activeAudioTrackId = activeAudioId >= 0 ? activeAudioId : null;
      this.activeSubtitleTrackId = this.isSubtitleEnabled && activeSubtitleId >= 0 ? activeSubtitleId : null;

      const audio: MediaTrack[] = [];
      const subtitle: MediaTrack[] = [];
      const video: MediaTrack[] = [];

      streams.forEach((s) => {
        const metadata = s.metadata || {};
        const lang = metadata.language || metadata.lang || '';
        const title = metadata.title || metadata.handler_name || '';
        const codecpar = s.codecparProxy;
        // AVPlayer 1.3.1 returns "Audio", "Video" and "Subtitle".
        const mediaType = s.mediaType.toLowerCase();
        const isExternal = externalIds.has(s.id);

        if (mediaType === 'audio') {
          const channels = codecpar.chLayout?.nbChannels;
          const trackLabel = this.buildAudioLabel(s.index, title, lang, {
            channels,
            sampleRate: codecpar.sampleRate,
          });
          audio.push({
            id: s.id,
            index: s.index,
            type: 'audio',
            label: trackLabel,
            language: lang,
            title,
            codec: codecpar.codecId ? String(codecpar.codecId) : undefined,
            channels,
            sampleRate: codecpar.sampleRate,
            selected: s.id === this.activeAudioTrackId,
            external: false,
          });
        } else if (mediaType === 'subtitle') {
          const trackLabel = this.buildSubtitleLabel(s.index, title, lang);
          subtitle.push({
            id: s.id,
            index: s.index,
            type: 'subtitle',
            label: trackLabel,
            language: lang,
            title,
            codec: codecpar.codecId ? String(codecpar.codecId) : undefined,
            selected: s.id === this.activeSubtitleTrackId,
            external: isExternal,
          });
        } else if (mediaType === 'video') {
          const disposition = Number((s as any).disposition ?? 0);
          if (Boolean((s as any).attachedPic) || Boolean(disposition & 0x0400)) {
            return;
          }
          video.push({
            id: s.id,
            index: s.index,
            type: 'video',
            label: `Video #${s.index + 1} (${codecpar.width || '?'}x${codecpar.height || '?'})`,
            width: codecpar.width,
            height: codecpar.height,
            codec: codecpar.codecId ? String(codecpar.codecId) : undefined,
            selected: s.id === activeVideoId,
            external: false,
          });
        }
      });

      this.adaptiveSubtitleIndexById.clear();
      if(this.adaptiveAudio?.player===this.player){
        const renditions=this.adaptiveAudio;
        this.activeAudioTrackId=renditions.selectedIndex>=0?renditions.selectedIndex:null;
        audio.splice(0,audio.length,...renditions.list.map((entry,index):MediaTrack=>({
          id:index,index,type:'audio',language:entry.lang||undefined,
          label:entry.lang||`Audio ${index+1}`,codec:entry.codec||undefined,
          selected:index===this.activeAudioTrackId,
          external:false,
        })));
      }
      if(this.adaptiveSubtitles?.player===this.player){
        const renditions=this.adaptiveSubtitles;
        const externalTracks=subtitle.filter(track=>externalIds.has(track.id));
        const externalSelected=externalIds.has(activeSubtitleId)&&this.isSubtitleEnabled;
        const renditionTracks=renditions.list.map((entry,index):MediaTrack=>{
          const id=externalIds.has(index)?200000+index:index;
          this.adaptiveSubtitleIndexById.set(id,index);
          return {
            id,index,type:'subtitle',language:entry.lang||undefined,label:entry.lang||`Subtitle ${index+1}`,
            codec:entry.codec||undefined,selected:!externalSelected&&index===renditions.selectedIndex&&this.isSubtitleEnabled,
            external:false,
          };
        });
        if(externalSelected){
          this.activeSubtitleTrackId=activeSubtitleId;
        }else if(this.isSubtitleEnabled&&renditions.selectedIndex>=0){
          this.activeSubtitleTrackId=renditionTracks[renditions.selectedIndex]?.id??renditions.selectedIndex;
        }else{
          this.activeSubtitleTrackId=null;
        }
        subtitle.splice(0,subtitle.length,...renditionTracks,...externalTracks);
      }
      this.cachedTracks = { audio, subtitle, video };
      this.events.onTracksChange?.(this.cachedTracks);
      this.emitState({
        audioTracks: audio,
        subtitleTracks: subtitle,
        videoTracks: video,
        selectedAudioTrackId: this.activeAudioTrackId,
        selectedSubtitleTrackId: this.activeSubtitleTrackId,
        diagnostics: this.getDiagnostics(),
      });
    } catch (err) {
      // A metadata integration failure must not look like a source without tracks.
      const error = normalizePlaybackError(err);
      this.events.onError?.(error);
      this.emitState({ error });
    }
  }

  private runTimelineOperation(
    operation: (player: AVPlayer) => Promise<void>,
    options?: { rethrow?: boolean; recoverableError?: boolean },
  ): Promise<void> {
    const player = this.player;
    const generation=this.sourceGeneration;
    if (!player) return Promise.resolve();
    const pending = this.timelineOperations.then(async () => {
      if (this.player !== player || this.isDestroyed || generation!==this.sourceGeneration) return;
      await operation(player);
    });
    if (options?.rethrow) {
      this.timelineOperations = pending.catch(() => {});
      return pending;
    }
    this.timelineOperations = pending.catch((err) => {
      if (this.player !== player || this.isDestroyed || generation !== this.sourceGeneration) return;
      const error = normalizePlaybackError(err);
      if (options?.recoverableError) error.recoverable = true;
      this.events.onError?.(error);
      this.emitState({ error });
    });
    return this.timelineOperations;
  }

  private async changeTrackAtCurrentTime(player: AVPlayer, generation: number, change: () => Promise<void>): Promise<void> {
    const wasPlaying = player.getStatus() === 6; // AVPlayerStatus.PLAYED
    if (wasPlaying) await player.pause();
    const position = player.currentTime;
    this.emitState({ status: 'buffering', error: null });
    let reloading = false;
    try {
      await change();
      // selectAudio in 1.3.1 can reconnect without flushing queued media.
      // Public seek resets both decoders/renderers and refills subtitle cues.
      if (!player.isLive()) await player.seek(position);
    } catch (err) {
      if (err instanceof MseAudioFallbackSignal) {
        reloading = true;
        return;
      }
      throw err;
    } finally {
      if (!reloading && this.player === player && !this.isDestroyed && generation === this.sourceGeneration) {
        this.applySubtitleDelay(player);
        if (wasPlaying) await player.play();
        // Both seek() and unpausing restart libmedia's subtitle loop.
        if (!this.isSubtitleEnabled) player.setSubtitleEnable(false);
        this.extractTracks();
        void this.refreshQualities().catch(()=>{});
        void this.refreshAdaptiveAudio().catch(()=>{});
        void this.refreshAdaptiveSubtitles().catch(()=>{});
        this.emitState({
          status: wasPlaying ? 'playing' : 'paused',
          subtitleEnabled: this.isSubtitleEnabled,
          audioNeedsUserGesture: this.needsAudioGesture(),
          diagnostics: this.getDiagnostics(),
        });
      }
    }
  }

  private buildAudioLabel(
    index: number,
    title: string,
    language: string,
    codecpar: { channels?: number; sampleRate?: number },
  ): string {
    const parts: string[] = [];
    if (title) parts.push(title);
    else if (language) parts.push(language.toUpperCase());
    else parts.push(`Audio Track ${index + 1}`);

    const extra: string[] = [];
    if (language && title) extra.push(language.toUpperCase());
    if (codecpar.channels) extra.push(`${codecpar.channels}ch`);
    if (codecpar.sampleRate) extra.push(`${Math.round(codecpar.sampleRate / 1000)}kHz`);

    return extra.length > 0 ? `${parts.join(' ')} (${extra.join(', ')})` : parts.join(' ');
  }

  private buildSubtitleLabel(index: number, title: string, language: string): string {
    if (title && language) return `${title} [${language.toUpperCase()}]`;
    if (title) return title;
    if (language) return `Subtitle [${language.toUpperCase()}]`;
    return `Subtitle Track ${index + 1}`;
  }
}
