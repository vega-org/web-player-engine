import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

// Exercise the real adapter against AVPlayer's public contract. These checks
// cannot establish browser codec support or replace real-media playback tests.
const dataUrl = (code) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
async function sourceModule(path, imports = {}) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
  });
  return dataUrl(outputText.replace(/(from\s+)(['"])([^'"]+)\2/g, (_, prefix, _quote, name) => {
    assert.ok(imports[name], `Unexpected runtime dependency: ${name}`);
    return `${prefix}${JSON.stringify(imports[name])}`;
  }).replace(/(import\(\s*)(['"])([^'"]+)\2(\s*\))/g, (match, prefix, _quote, name, suffix) =>
    imports[name] ? `${prefix}${JSON.stringify(imports[name])}${suffix}` : match));
}

const mockUrl = dataUrl(`
  export const Events = Object.fromEntries([
    'LOADING', 'LOADED', 'PLAYING', 'PAUSED', 'ENDED', 'TIME', 'STREAM_UPDATE',
    'CHANGED', 'ERROR', 'RESUME', 'AUDIO_CONTEXT_RUNNING','STOPPED','TIMEOUT'
  ].map(key => [key, key]));
  export default class AVPlayer {
    static latest;
    constructor(options = {}) {
      AVPlayer.latest = this;
      this.options = options;
      this.events = new Map();
      this.streams = [];
      this.audioId = this.videoId = this.subtitleId = -1;
      this.currentTime = 0n;
      this.stats = {};
      this.suspended = false;
      this.resumeCalls = 0;
      this.subtitleEnabled = true;
      this.status = 4;
      this.calls = [];
    }
    on(event, listener) { this.events.set(event, listener); }
    emit(event, ...args) { this.events.get(event)?.(...args); }
    async load(source,options) { if (AVPlayer.loadGate) await AVPlayer.loadGate; this.loadOptions=options; this.streams = structuredClone(AVPlayer.nextStreams); this.emit(Events.LOADED); }
    async play() {
      this.calls.push('play');
      if (this.started) { this.status = 6; this.subtitleEnabled = true; return; }
      this.started = true;
      this.audioId = this.streams.find(s => s.mediaType.toLowerCase() === 'audio')?.id ?? -1;
      this.videoId = this.streams.find(s => s.mediaType.toLowerCase() === 'video')?.id ?? -1;
      this.subtitleId = this.streams.find(s => s.mediaType.toLowerCase() === 'subtitle')?.id ?? -1;
      this.suspended = !!AVPlayer.suspendOnPlay;
      this.status = 6;
      if (this.suspended) this.emit(Events.RESUME);
      this.emit(Events.PLAYING);
    }
    async resume() { this.resumeCalls++; this.suspended = false; this.emit(Events.AUDIO_CONTEXT_RUNNING); }
    isSuspended() { return this.suspended; }
    getStreams() { return this.streams; }
    getExternalSubtitle(){return [];}
    getSelectedAudioStreamId() { return this.audioId; }
    getSelectedVideoStreamId() { return this.videoId; }
    getSelectedSubtitleStreamId() { return this.subtitleId; }
    getDuration() { return 120000n; }
    getStats() { return this.stats; }
    getStatus() { return this.status; }
    isLive() { return false; }
    async pause() { this.calls.push('pause'); this.status = 8; }
    isMSE() { return false; }
    setVolume() {}
    setPlaybackRate() {}
    setRenderMode(mode) {this.renderMode=mode;}
    resize(width,height) { this.resizeCalls=(this.resizeCalls||0)+1;this.viewport=[width,height]; }
    setSubtitleEnable(enabled) { this.calls.push('subtitle-enable:' + enabled); this.subtitleEnabled = enabled; }
    setSubtitleDelay(delay) { this.subtitleDelay = delay; }
    async seek(time) {
      if (!this.started) throw new Error('No selected streams to seek');
      this.calls.push('seek:' + time);
      this.subtitleEnabled = true; // libmedia seek restarts subtitle rendering.
      this.currentTime = time;
    }
    async selectAudio(id) {
      if (!this.started) throw new Error('Cannot switch before playback initializes streams');
      this.calls.push('audio:' + id);
      this.audioId = id;
      this.emit(Events.CHANGED);
    }
    // Emulates patched libmedia routing (scripts/patch-libmedia.mjs): on
    // HLS/DASH, true = rendition index, false = stream ID, omitted = external
    // stream IDs take the file path and anything else is a rendition index.
    async selectSubtitle(id, rendition) {
      if (!this.started) throw new Error('Cannot switch before playback initializes streams');
      const adaptive = !!(this.isHls?.() || this.isDash?.());
      if (adaptive && (rendition === true || (rendition === undefined && !this.getExternalSubtitle().some(t => t.streamId === id)))) {
        this.calls.push('rendition:' + id);
        this.renditionIndex = id;
        this.emit(Events.CHANGED);
        return;
      }
      this.calls.push('subtitle:' + id);
      this.subtitleId = id;
      this.emit(Events.CHANGED);
    }
    async loadExternalSubtitle() {
      this.streams.push({ id: 902, index: 5, mediaType: 'Subtitle', metadata: { language: 'eng' }, codecparProxy: { codecId: 94225 } });
      this.emit(Events.STREAM_UPDATE);
      return 0;
    }
    async destroy() { this.destroyCalls = (this.destroyCalls || 0) + 1; this.destroyed = true; this.status = 0; this.emit(Events.STOPPED); }
  }
`);
const { default: MockAVPlayer, Events } = await import(mockUrl);
const errorsUrl = await sourceModule('../src/player/errors.ts');
const playbackStateUrl = await sourceModule('../src/core/playback-state.ts');
const torrentSourceUrl = await sourceModule('../src/delivery/torrentSource.ts');
const engineUrl = await sourceModule('../src/player/LibmediaEngine.ts', {
  '@libmedia/avplayer': mockUrl,
  '../core/playback-state': playbackStateUrl,
  './errors': errorsUrl,
  '../delivery/torrentSource': torrentSourceUrl,
  './capabilities': dataUrl('export const detectEnvironmentCapabilities = () => ({ webCodecs: true, audioWorklet: true });'),
});
const { LibmediaEngine } = await import(engineUrl);

const tracks = [
  { id: 30, index: 0, mediaType: 'Video', metadata: {}, codecparProxy: { codecId: 173, width: 1280, height: 720 } },
  { id: 51, index: 1, mediaType: 'Audio', metadata: { language: 'eng', title: 'English' }, codecparProxy: { codecId: 86018, chLayout: { nbChannels: 6 }, sampleRate: 48000 } },
  { id: 72, index: 2, mediaType: 'Subtitle', metadata: { language: 'eng' }, codecparProxy: { codecId: 94225 } },
  { id: 99, index: 3, mediaType: 'Audio', metadata: { language: 'fra' }, codecparProxy: { codecId: 86019, chLayout: { nbChannels: 2 }, sampleRate: 48000 } },
  { id: 110, index: 4, mediaType: 'Attachment', metadata: { title: 'Font' }, codecparProxy: {} },
];

async function loaded(options = {}) {
  MockAVPlayer.nextStreams = options.streams ?? tracks;
  MockAVPlayer.suspendOnPlay = options.suspendOnPlay ?? false;
  const engine = new LibmediaEngine();
  const state = {};
  const errors = [];
  engine.attach({});
  engine.setEventListeners({
    onStateChange: (partial) => Object.assign(state, partial),
    onError: (error) => errors.push(error),
  });
  await engine.load({ id: 'test', source: 'https://test.invalid/sample.mkv', ...options.source });
  return { engine, player: MockAVPlayer.latest, state, errors };
}

test('AVPlayer title-case types expose all media tracks and exclude attachments', async () => {
  const { engine, state, errors } = await loaded();
  assert.deepEqual(state.audioTracks.map(t => t.id), [51, 99]);
  assert.deepEqual(state.subtitleTracks.map(t => t.id), [72]);
  assert.deepEqual(state.videoTracks.map(t => t.id), [30]);
  assert.equal(state.audioTracks[0].channels, 6);
  assert.match(state.audioTracks[0].label, /6ch/);
  assert.equal(state.audioTracks[0].language, 'eng');
  assert.equal(state.selectedAudioTrackId, 51);
  assert.equal(state.audioTracks[0].selected, true);
  assert.equal(state.diagnostics.resolution, '1280x720');
  assert.deepEqual(errors, []);
  await engine.destroy();
});

test('initial selections use stream IDs after playback initializes, preserving position', async () => {
  const { engine, state, player, errors } = await loaded({
    source: { audioTrackId: 99, subtitleTrackId: 72, startPosition: 23 },
  });
  assert.equal(state.selectedAudioTrackId, 99);
  assert.equal(state.selectedSubtitleTrackId, 72);
  assert.equal(player.currentTime, 23000n);
  assert.deepEqual(errors, []);
  await engine.destroy();
});

test('audio suspension is visible and explicit resume does not reload or seek', async () => {
  const { engine, state, player } = await loaded({ suspendOnPlay: true });
  assert.equal(state.audioNeedsUserGesture, true);
  player.currentTime = 12000n;
  await engine.resumeAudio();
  assert.equal(player.resumeCalls, 1);
  assert.equal(player.currentTime, 12000n);
  assert.equal(state.audioNeedsUserGesture, false);
  await engine.destroy();
});

test('disabling subtitles survives stream updates and can be re-enabled', async () => {
  const { engine, state, player } = await loaded();
  await engine.selectSubtitleTrack(-1);
  player.emit(Events.STREAM_UPDATE);
  assert.equal(state.selectedSubtitleTrackId, null);
  assert.equal(state.subtitleTracks[0].selected, false);
  assert.equal(player.subtitleEnabled, false);
  await engine.setSubtitleEnabled(true);
  assert.equal(state.selectedSubtitleTrackId, 72);
  assert.equal(state.subtitleTracks[0].selected, true);
  await engine.destroy();
});

test('external subtitle success status is not mistaken for its stream ID', async () => {
  const { engine, state, player } = await loaded();
  const id = await engine.loadExternalSubtitle({ source: 'https://test.invalid/subtitle.srt' });
  assert.equal(id, 902);
  assert.equal(state.selectedSubtitleTrackId, 902);
  assert.equal(player.subtitleEnabled, true);
  assert.equal(state.subtitleTracks.find(t => t.id === 902).selected, true);
  await engine.destroy();
});

test('new video-only source clears previous audio/subtitle metadata and destroys old player', async () => {
  const { engine, state, player } = await loaded();
  MockAVPlayer.nextStreams = [tracks[0]];
  await engine.load({ id: 'second', source: 'https://test.invalid/video-only.mp4' });
  assert.equal(player.destroyed, true);
  assert.deepEqual(state.audioTracks, []);
  assert.deepEqual(state.subtitleTracks, []);
  assert.equal(state.selectedAudioTrackId, null);
  assert.equal(state.diagnostics.audioCodec, undefined);
  await engine.destroy();
});

test('metadata extraction failure is surfaced rather than reported as absent tracks', async () => {
  const { engine, state, player, errors } = await loaded();
  player.getStreams = () => { throw new Error('Track metadata unavailable'); };
  player.emit(Events.STREAM_UPDATE);
  assert.match(state.error.message, /Track metadata unavailable/);
  assert.equal(errors.length, 1);
  await engine.destroy();
});

test('diagnostics use real stat fields, convert BigInt counters and preserve a zero clock', async () => {
  const { engine, player } = await loaded();
  player.stats = {
    audioFrameDecodeCount: 20n, audioFrameRenderCount: 18n, audioDecodeErrorPacketCount: 2,
    videoFrameDecodeCount: 30n, videoFrameDropCount: 3,
    bufferReceiveBytes: 1048576n,videoPacketQueueLength:0,audioPacketQueueLength:12,
    videoDecodeFramerate:18,videoRenderFramerate:17,videoEncodeFramerate:24,
    audioCurrentTime: 0n, videoCurrentTime: 40n, audiocodec: 'mp4a.40.2',
  };
  const stats = engine.getDiagnostics();
  assert.equal(stats.audioFrameDecodeCount, 20);
  assert.equal(stats.audioFrameRenderCount, 18);
  assert.equal(stats.audioDecodeErrorPacketCount, 2);
  assert.equal(stats.videoFrameDropCount, 3);
  assert.equal(stats.bufferReceiveBytes,1048576);
  assert.equal(stats.videoPacketQueueLength,0);
  assert.equal(stats.audioPacketQueueLength,12);
  assert.equal(stats.videoDecodeFramerate,18);
  assert.equal(stats.videoRenderFramerate,17);
  assert.equal(stats.videoEncodeFramerate,24);
  assert.equal(stats.audioCurrentTime, 0);
  assert.equal(stats.avSyncDiffMs, 40);
  assert.equal(stats.audioCodec, 'mp4a.40.2');
  assert.equal(stats.decoderPath, 'unknown'); // API availability is not decoder evidence.
  assert.equal(stats.isHardwareAccelerated, null);
  await engine.destroy();
});

test('startup does not clear the subtitle cues initialized by AVPlayer', async () => {
  const { engine, player } = await loaded();
  assert.equal(player.calls.includes('subtitle-enable:true'), false);
  await engine.destroy();
});

test('audio switching flushes both pipelines at the same position and restores playback', async () => {
  const { engine, player, state } = await loaded();
  player.currentTime = 37000n;
  player.calls = [];
  await engine.selectAudioTrack(99);
  assert.deepEqual(player.calls, ['pause', 'audio:99', 'seek:37000', 'play']);
  assert.equal(state.selectedAudioTrackId, 99);
  assert.equal(player.currentTime, 37000n);
  assert.equal(state.status, 'playing');
  await engine.destroy();
});

test('switching audio while paused preserves the paused state', async () => {
  const { engine, player, state } = await loaded();
  await engine.pause();
  player.currentTime = 16000n;
  player.calls = [];
  await engine.selectAudioTrack(99);
  assert.deepEqual(player.calls, ['audio:99', 'seek:16000']);
  assert.equal(state.status, 'paused');
  await engine.destroy();
});

test('rapid switch and seek commands cannot overlap a decoder transition', async () => {
  const { engine, player } = await loaded();
  let release;
  const switched = new Promise(resolve => { release = resolve; });
  player.selectAudio = async (id) => {
    player.calls.push('audio-start');
    await switched;
    player.audioId = id;
    player.calls.push('audio-end');
  };
  player.currentTime = 20000n;
  player.calls = [];
  const changing = engine.selectAudioTrack(99);
  const seeking = engine.seek(50);
  const pausing = engine.pause();
  await new Promise(setImmediate);
  assert.deepEqual(player.calls, ['pause', 'audio-start']);
  release();
  await Promise.all([changing, seeking, pausing]);
  assert.deepEqual(player.calls, ['pause', 'audio-start', 'audio-end', 'seek:20000', 'play', 'seek:50000', 'pause']);
  assert.equal(player.currentTime, 50000n);
  assert.equal(player.getStatus(), 8);
  await engine.destroy();
});

test('subtitle switching refills cues without a second queue-clearing enable call', async () => {
  const { engine, player, state } = await loaded({ streams: [
    ...tracks,
    { id: 88, index: 5, mediaType: 'Subtitle', metadata: { language: 'fra' }, codecparProxy: { codecId: 94225 } },
  ] });
  player.currentTime = 45000n;
  player.calls = [];
  await engine.selectSubtitleTrack(88);
  assert.deepEqual(player.calls, ['pause', 'subtitle:88', 'seek:45000', 'play']);
  assert.equal(state.selectedSubtitleTrackId, 88);
  await engine.destroy();
});

test('disabled subtitles stay off after seeking and changing audio', async () => {
  const { engine, player, state } = await loaded();
  await engine.setSubtitleEnabled(false);
  await engine.seek(12);
  await engine.selectAudioTrack(99);
  assert.equal(player.subtitleEnabled, false);
  assert.equal(state.subtitleEnabled, false);
  assert.equal(state.selectedSubtitleTrackId, null);
  await engine.destroy();
});

test('a rejected track change is reported and does not block subsequent controls', async () => {
  const { engine, player, state } = await loaded();
  player.selectAudio = async () => { throw new Error('Audio decoder could not reopen'); };
  await engine.selectAudioTrack(99);
  assert.match(state.error.message, /Audio decoder could not reopen/);
  assert.equal(state.status, 'playing');
  assert.equal(state.selectedAudioTrackId, 51);
  await engine.seek(10);
  assert.equal(player.currentTime, 10000n);
  assert.equal(state.error, null);
  await engine.destroy();
});

test('an ignored subtitle selection is reported instead of displaying a false selection', async () => {
  const { engine, player, state } = await loaded({ streams: [
    ...tracks,
    { id: 88, index: 5, mediaType: 'Subtitle', metadata: {}, codecparProxy: { codecId: 94214 } },
  ] });
  player.selectSubtitle = async () => {};
  await engine.selectSubtitleTrack(88);
  assert.match(state.error.message, /codec 94214.*libmedia did not confirm/);
  assert.equal(state.selectedSubtitleTrackId, 72);
  await engine.destroy();
});

test('unload releases the active player and allows playback to start again with live listeners', async () => {
  const {engine,player,state}=await loaded();
  await engine.unload();
  assert.equal(player.destroyed,true);
  assert.equal(state.status,'idle');
  assert.deepEqual(state.audioTracks,[]);
  await engine.load({id:'reopen',source:'https://test.invalid/reopen.mkv'});
  assert.equal(state.status,'playing');
  assert.equal(state.selectedAudioTrackId,51);
  await engine.destroy();
});

test('unloading an opening source prevents its delayed completion from restarting playback',async()=>{
 const original=MockAVPlayer.prototype.load;
 let release;
 MockAVPlayer.prototype.load=async function(){this.streams=structuredClone(tracks);await new Promise(resolve=>{release=resolve;});this.emit(Events.LOADED);};
 const engine=new LibmediaEngine();const state={};engine.attach({});engine.setEventListeners({onStateChange:next=>Object.assign(state,next)});
 try{
  const loading=engine.load({id:'slow',source:'https://test.invalid/slow.mkv'});
  await new Promise(setImmediate);
  await engine.unload();release();await loading;
  assert.equal(state.status,'idle');assert.equal(state.error,null);
 }finally{MockAVPlayer.prototype.load=original;await engine.destroy();}
});

test('errors from a superseded source cannot replace the new source state',async()=>{
 const original=MockAVPlayer.prototype.load;
 let reject;
 MockAVPlayer.prototype.load=async function(){await new Promise((_,fail)=>{reject=fail;});};
 const engine=new LibmediaEngine();const state={};engine.attach({});engine.setEventListeners({onStateChange:next=>Object.assign(state,next)});
 try{
  const old=engine.load({id:'old',source:'https://test.invalid/old.mkv'});
  await new Promise(setImmediate);MockAVPlayer.prototype.load=original;MockAVPlayer.nextStreams=tracks;
  await engine.load({id:'new',source:'https://test.invalid/new.mkv'});
  reject(new Error('Old source failed late'));await old;
  assert.equal(state.status,'playing');assert.equal(state.error,null);assert.equal(state.selectedAudioTrackId,51);
 }finally{MockAVPlayer.prototype.load=original;await engine.destroy();}
});

test('renderer follows viewport changes and releases its observer on destroy', async () => {
  const previous=globalThis.ResizeObserver;
  let observer;
  globalThis.ResizeObserver=class {
    constructor(callback){this.callback=callback;observer=this;}
    observe(target){this.target=target;}
    disconnect(){this.disconnected=true;}
  };
  const engine=new LibmediaEngine();
  try {
    const container={clientWidth:960,clientHeight:540};
      engine.setAspectFit(true);
    MockAVPlayer.nextStreams=tracks;
    engine.attach(container);
    await engine.load({id:'viewport',source:'https://test.invalid/video.mkv'});
    const player=MockAVPlayer.latest;
      assert.equal(player.renderMode,1);
    assert.deepEqual(player.viewport,[960,540]);
      const resizeCalls=player.resizeCalls;
      observer.callback();
      assert.equal(player.resizeCalls,resizeCalls,'Unchanged dimensions must not trigger a ResizeObserver feedback loop');
    container.clientWidth=2048;container.clientHeight=1024;
    observer.callback();
    assert.deepEqual(player.viewport,[2048,1024]);
    container.clientWidth=0;observer.callback();
    assert.deepEqual(player.viewport,[2048,1024]);
    await engine.destroy();
    assert.equal(observer.disconnected,true);
  } finally {await engine.destroy();globalThis.ResizeObserver=previous;}
});

test('frozen playback becomes buffering and recovers only on advancing media time',async()=>{
 const {engine,player,state,errors}=await loaded();
 const start=engine.lastProgressAt;
 engine.inspectProgress(start+2000);
 assert.equal(state.status,'playing');
 engine.inspectProgress(start+3100);
 assert.equal(state.status,'buffering');
 assert.deepEqual(errors,[]);
 player.emit(Events.TIME,0n);
 assert.equal(state.status,'buffering');
 player.currentTime=1000n;
 engine.inspectProgress(start+4100);
 assert.equal(state.status,'playing');
 await engine.destroy();
 assert.equal(engine.progressTimer,null);
});

test('pause, seek, audio gesture and fatal errors are not mistaken for a stall',async()=>{
 const {engine,player,state}=await loaded();
 await engine.pause();
 engine.inspectProgress(engine.lastProgressAt+10000);
 assert.equal(state.status,'paused');
 await engine.play();
 player.suspended=true;
 engine.inspectProgress(engine.lastProgressAt+10000);
 assert.equal(state.status,'playing');
 player.suspended=false;player.status=9;
 engine.inspectProgress(engine.lastProgressAt+10000);
 assert.equal(state.status,'playing');
 player.status=6;player.emit(Events.ERROR,new Error('decoder failed'));
 engine.inspectProgress(engine.lastProgressAt+10000);
 assert.equal(state.status,'error');
 await engine.destroy();
});

test('stopped and timeout events and silent terminal status update playback',async()=>{
 const {engine,player,state}=await loaded();
 player.emit(Events.TIMEOUT);
 assert.equal(state.status,'buffering');
 player.emit(Events.STOPPED);
 assert.equal(state.status,'ended');
 await engine.play();player.status=7;
 engine.inspectProgress();
 assert.equal(state.status,'ended');
 await engine.destroy();
});

test('receiver retry policy is passed to the libmedia public loader options',async()=>{
 const {engine,player}=await loaded({source:{networkRetryCount:0}});
 assert.deepEqual(player.loadOptions.ioLoaderOptions,{retryCount:0});
 await engine.destroy();
});


test('HLS quality uses rendition indices, immediate switching on VOD and smooth switching on live',async()=>{
 const {engine,player,state}=await loaded();
 player.isHls=()=>true;player.isDash=()=>false;player.isLive=()=>false;
 let selectedIndex=0;const smoothCalls=[];
 player.getVideoList=async()=>({list:[{width:1280,height:720,frameRate:24,codec:'avc1',bandwidth:2000000},{width:1920,height:1080,frameRate:24,codec:'avc1',bandwidth:5000000}],selectedIndex});
 player.selectVideo=async(id,smooth)=>{smoothCalls.push(smooth);selectedIndex=id;};
 player.currentTime=45000n;
 await engine.refreshQualities();
 assert.deepEqual(state.qualities.map(q=>q.label),['720p','1080p']);
 await engine.selectQuality(1);
 assert.equal(state.selectedQualityId,1);assert.equal(player.currentTime,45000n);assert.equal(state.qualityChanging,false);
 player.isLive=()=>true;
 await engine.selectQuality(0);
 assert.deepEqual(smoothCalls,[false,true]);
 await engine.selectQuality(99);assert.match(state.error.message,/unavailable/);
 player.selectVideo=async()=>{throw new Error('switch failed');};
 await engine.selectQuality(1);assert.match(state.error.message,/switch failed/);
 assert.equal(state.qualityChanging,false);
 await engine.destroy();
});


test('HLS alternate audio uses rendition indices and survives demux track refreshes',async()=>{
 const {engine,player,state}=await loaded();
 try{
  player.isHls=()=>true;player.isDash=()=>false;
  let selectedIndex=0;
  player.getAudioList=async()=>({list:[{lang:'eng',codec:'aac'},{lang:'hin',codec:'aac'},{lang:'tam',codec:'aac'}],selectedIndex});
  const switches=[];
  player.selectAudio=async(id,smooth)=>{switches.push([id,smooth]);selectedIndex=id;};
  player.currentTime=45000n;
  await engine.refreshAdaptiveAudio();
  assert.deepEqual(state.audioTracks.map(track=>[track.id,track.language]),[[0,'eng'],[1,'hin'],[2,'tam']]);
  assert.equal(state.selectedAudioTrackId,0);
  engine.extractTracks();assert.equal(state.audioTracks.length,3);
  await engine.selectAudioTrack(2);
  assert.deepEqual(switches,[[2,false]]);assert.equal(state.selectedAudioTrackId,2);
  assert.equal(player.currentTime,45000n);
  await engine.selectAudioTrack(99);assert.match(state.error.message,/rendition 99 is unavailable/);
 }finally{await engine.destroy();}
});


test('HLS subtitle rendition switches use playlist indices instead of demux IDs',async()=>{
 const {engine,player,state}=await loaded();
 try{
  player.isHls=()=>true;player.isDash=()=>false;
  let selectedIndex=0;
  player.getSubtitleList=async()=>({list:[{lang:'eng',codec:'webvtt'},{lang:'hin',codec:'webvtt'}],selectedIndex});
  const switches=[];player.selectSubtitle=async id=>{switches.push(id);selectedIndex=id;};
  await engine.refreshAdaptiveSubtitles();
  assert.deepEqual(state.subtitleTracks.map(track=>track.id),[0,1]);
  await engine.selectSubtitleTrack(1);
  assert.deepEqual(switches,[1]);assert.equal(state.selectedSubtitleTrackId,1);
  await engine.selectSubtitleTrack(-1);assert.equal(state.selectedSubtitleTrackId,null);
  await engine.selectSubtitleTrack(1);assert.equal(state.selectedSubtitleTrackId,1);
  assert.equal(state.subtitleEnabled,true);
 }finally{await engine.destroy();}
});


test('late HLS subtitle lists resolve demux IDs by language before selecting a rendition',async()=>{
 const {engine,player,state}=await loaded();
 try{
  player.isHls=()=>true;player.isDash=()=>false;
  let selectedIndex=0;const calls=[];
  player.getSubtitleList=async()=>({list:[{lang:'hin',codec:'webvtt'},{lang:'eng',codec:'webvtt'}],selectedIndex});
  player.selectSubtitle=async id=>{calls.push(id);selectedIndex=id;};
  await engine.selectSubtitleTrack(72);
  assert.deepEqual(calls,[1]);assert.equal(state.selectedSubtitleTrackId,1);
 }finally{await engine.destroy();}
});

test('embedded-only HLS subtitles report the loader limitation without sending a stream ID as a rendition index',async()=>{
 const {engine,player,state}=await loaded();
 try{
  player.isHls=()=>true;player.isDash=()=>false;
  player.getSubtitleList=async()=>({list:[],selectedIndex:-1});player.getExternalSubtitle=()=>[];
  player.streams.push({...tracks[2],id:14});
  engine.extractTracks();const calls=[];player.selectSubtitle=async id=>calls.push(id);
  await engine.selectSubtitleTrack(14);
  assert.deepEqual(calls,[]);assert.match(state.error.message,/no selectable subtitle renditions/);
 }finally{await engine.destroy();}
});


test('external subtitle files on HLS select their stream ID without requiring playlist renditions',async()=>{
 const {engine,player,state}=await loaded();
 try{
  player.isHls=()=>true;player.isDash=()=>false;
  player.getSubtitleList=async()=>({list:[],selectedIndex:-1});
  player.getExternalSubtitle=()=>[{source:'https://test.invalid/sub.srt',streamId:14}];
  player.streams.push({...tracks[2],id:14});engine.extractTracks();
  const calls=[];player.selectSubtitle=async id=>{calls.push(id);player.subtitleId=id;};
  await engine.selectSubtitleTrack(14);
  assert.deepEqual(calls,[14]);assert.equal(state.selectedSubtitleTrackId,14);
  assert.equal(player.calls.some(call=>String(call).startsWith('seek')),false);
  assert.equal(player.calls.includes('pause'),false);
 }finally{await engine.destroy();}
});


test('MSE audio does not request permission because an unused shared AudioContext is suspended',async()=>{
 const {engine,player,state}=await loaded();
 try{
  player.isMSE=()=>true;player.suspended=true;
  player.emit(Events.PLAYING);assert.equal(state.audioNeedsUserGesture,false);
  player.emit(Events.RESUME);assert.equal(state.audioNeedsUserGesture,true);
  player.resume=async()=>{};await engine.resumeAudio();
  assert.equal(state.audioNeedsUserGesture,false);
  player.emit(Events.PLAYING);assert.equal(state.audioNeedsUserGesture,false);
 }finally{await engine.destroy();}
});

test('audio resume waits for delayed browser context activation without asking for another click',async()=>{
 const {engine,player,state}=await loaded();
 try{
  player.suspended=true;player.emit(Events.RESUME);
  player.resume=async()=>{setTimeout(()=>{player.suspended=false;},120);};
  await engine.resumeAudio();assert.equal(state.audioNeedsUserGesture,false);
 }finally{await engine.destroy();}
});


test('VOD HLS audio switching does not wait for the smooth future-segment path',async()=>{
 const {engine,player,state}=await loaded();
 try{
  player.isHls=()=>true;player.isDash=()=>false;player.isLive=()=>false;
  let selectedIndex=0;
  player.getAudioList=async()=>({list:[{lang:'eng',codec:'aac'},{lang:'hin',codec:'aac'}],selectedIndex});
  player.selectAudio=async(id,smooth)=>{
   if(smooth)await new Promise(()=>{});
   selectedIndex=id;
  };
  await engine.selectAudioTrack(1);
  assert.equal(state.selectedAudioTrackId,1);assert.equal(state.status,'playing');
 }finally{await engine.destroy();}
});


test('zero-based external subtitles compensate HLS audio timestamp origin without changing manual delay',async()=>{
 const {engine,player,state}=await loaded();
 try{
  player.isHls=()=>true;player.isDash=()=>false;
  player.streams.find(stream=>stream.id===51).startTime=126000n;
  player.streams.find(stream=>stream.id===51).timeBase={num:1,den:90000};
  player.streams.find(stream=>stream.id===72).startTime=39289n;
  player.getExternalSubtitle=()=>[{streamId:72,source:'https://test.invalid/sub.srt'}];
  engine.setSubtitleDelay(0);assert.equal(player.subtitleDelay,1400);
  assert.equal(state.subtitleDelay,0);
  engine.setSubtitleDelay(0.5);assert.equal(player.subtitleDelay,1900);
  await engine.seek(120);assert.equal(player.subtitleDelay,1900);
  player.getExternalSubtitle=()=>[];
  engine.setSubtitleDelay(0.5);assert.equal(player.subtitleDelay,500);
  player.getExternalSubtitle=()=>[{streamId:72}];player.isHls=()=>false;
  engine.setSubtitleDelay(0);assert.equal(player.subtitleDelay,0);
 }finally{await engine.destroy();}
});

test('load rejects and emits error state when initial playback fails', async () => {
  const originalPlay = MockAVPlayer.prototype.play;
  MockAVPlayer.nextStreams = tracks;
  MockAVPlayer.prototype.play = async () => { throw new Error('Initial decoder startup failed'); };
  const engine = new LibmediaEngine();
  const state = {};
  const errors = [];
  engine.attach({});
  engine.setEventListeners({
    onStateChange: (partial) => Object.assign(state, partial),
    onError: (error) => errors.push(error),
  });
  try {
    await assert.rejects(engine.load({ id: 'fail-play', source: 'https://test.invalid/sample.mkv' }), /Initial decoder startup failed/);
    assert.equal(state.status, 'error');
    assert.equal(errors.length, 1);
    assert.match(state.error.message, /Initial decoder startup failed/);
  } finally {
    MockAVPlayer.prototype.play = originalPlay;
    await engine.destroy();
  }
});

test('Events.LOADED does not emit unselected tracks before play initializes defaults', async () => {
  const originalPlay = MockAVPlayer.prototype.play;
  MockAVPlayer.nextStreams = tracks;
  const emissions = [];
  MockAVPlayer.prototype.play = async function () {
    emissions.push(['before-play', this.streams.length]);
    return originalPlay.call(this);
  };
  const engine = new LibmediaEngine();
  engine.attach({});
  engine.setEventListeners({
    onStateChange: (partial) => {
      if (partial.subtitleTracks?.length) {
        emissions.push(['subtitleTracks', partial.subtitleTracks.map((t) => [t.id, t.selected])]);
      }
    },
  });
  try {
    await engine.load({ id: 'loaded-order', source: 'https://test.invalid/sample.mkv' });
    const subEmissions = emissions.filter(([kind]) => kind === 'subtitleTracks');
    assert.ok(subEmissions.length >= 1);
    assert.deepEqual(subEmissions[0][1], [[72, true]]);
  } finally {
    MockAVPlayer.prototype.play = originalPlay;
    await engine.destroy();
  }
});

test('HLS audio switch rejects empty rendition list without passing stream ID as rendition index', async () => {
  const { engine, player, state } = await loaded();
  try {
    player.isHls = () => true;
    player.isDash = () => false;
    player.getAudioList = async () => ({ list: [], selectedIndex: -1 });
    const calls = [];
    player.selectAudio = async (id) => { calls.push(id); };
    await engine.selectAudioTrack(99);
    assert.deepEqual(calls, []);
    assert.match(state.error.message, /no selectable audio renditions/);
    assert.equal(state.error.recoverable, true);
  } finally {
    await engine.destroy();
  }
});

test('MSE audio switch incompatibility falls back to decoder mode preserving position and selection', async () => {
  MockAVPlayer.nextStreams = tracks;
  const players = [];
  const originalLoad = MockAVPlayer.prototype.load;
  const originalSelectAudio = MockAVPlayer.prototype.selectAudio;
  const originalSeek = MockAVPlayer.prototype.seek;
  const originalIsMse = MockAVPlayer.prototype.isMSE;
  MockAVPlayer.prototype.load = async function (source, options) {
    players.push(this);
    await originalLoad.call(this, source, options);
  };
  MockAVPlayer.prototype.isMSE = function () {
    return !this.options?.checkUseMSE;
  };
  MockAVPlayer.prototype.selectAudio = async function (id) {
    if (this.isMSE() && id === 99) {
      throw new Error('select audio stream(3) not support mse');
    }
    return originalSelectAudio.call(this, id);
  };
  const engine = new LibmediaEngine();
  const state = {};
  const errors = [];
  engine.attach({});
  engine.setEventListeners({
    onStateChange: (partial) => Object.assign(state, partial),
    onError: (error) => errors.push(error),
  });
  try {
    await engine.load({ id: 'mse-fallback', source: 'https://test.invalid/dual.mkv' });
    players[0].currentTime = 42000n;
    await engine.selectAudioTrack(99);
    assert.equal(players.length, 2);
    assert.equal(typeof players[1].options.checkUseMSE, 'function');
    assert.equal(players[1].options.checkUseMSE([]), false);
    assert.equal(state.selectedAudioTrackId, 99);
    assert.equal(players[1].currentTime, 42000n);
    assert.equal(errors.length, 0);
  } finally {
    MockAVPlayer.prototype.load = originalLoad;
    MockAVPlayer.prototype.selectAudio = originalSelectAudio;
    MockAVPlayer.prototype.seek = originalSeek;
    MockAVPlayer.prototype.isMSE = originalIsMse;
    await engine.destroy();
  }
});

test('failed track or quality switch marks error recoverable without leaving playing state', async () => {
  const { engine, player, state } = await loaded({
    streams: [
      ...tracks,
      { id: 88, index: 5, mediaType: 'Subtitle', metadata: { language: 'fra' }, codecparProxy: { codecId: 94225 } },
    ],
  });
  try {
    player.selectSubtitle = async () => { throw new Error('Subtitle reopen failed'); };
    await engine.selectSubtitleTrack(88);
    assert.match(state.error.message, /Subtitle reopen failed/);
    assert.equal(state.error.recoverable, true);
    player.isHls = () => true;
    player.isDash = () => false;
    player.getVideoList = async () => ({ list: [{ width: 1280, height: 720 }], selectedIndex: 0 });
    await engine.selectQuality(99);
    assert.equal(state.error.recoverable, true);
    assert.equal(state.status, 'playing');
  } finally {
    await engine.destroy();
  }
});

test('getDiagnostics returns safe defaults without masking the original load error when streams are unavailable', async () => {
  const originalLoad = MockAVPlayer.prototype.load;
  const originalGetDuration = MockAVPlayer.prototype.getDuration;
  const originalGetStreams = MockAVPlayer.prototype.getStreams;
  const originalGetExternalSubtitle = MockAVPlayer.prototype.getExternalSubtitle;
  const streamsError = new TypeError("Cannot read properties of undefined (reading 'streams')");
  MockAVPlayer.prototype.getDuration = function () { throw streamsError; };
  MockAVPlayer.prototype.getStreams = function () { throw streamsError; };
  MockAVPlayer.prototype.getExternalSubtitle = function () { throw streamsError; };
  MockAVPlayer.prototype.load = async () => { throw new Error('open stream failed: Http code invalid, 403'); };

  const engine = new LibmediaEngine();
  const state = {};
  const diagnosticsOnError = [];
  engine.attach({});
  engine.setEventListeners({
    onStateChange: (partial) => Object.assign(state, partial),
    onError: () => {
      diagnosticsOnError.push(engine.getDiagnostics());
    },
  });
  try {
    await assert.rejects(
      engine.load({ id: 'open-fail-403', source: 'https://test.invalid/master.m3u8' }),
      /open stream failed: Http code invalid, 403/,
    );
    assert.equal(state.status, 'error');
    assert.match(state.error.message, /Http code invalid, 403/);
    assert.equal(diagnosticsOnError.length, 1);
    assert.equal(diagnosticsOnError[0].duration, 0);
    assert.equal(diagnosticsOnError[0].currentTime, 0);
    assert.deepEqual(diagnosticsOnError[0].streamStartTimes, []);
    assert.equal(diagnosticsOnError[0].externalSubtitleSelected, false);
    assert.equal(diagnosticsOnError[0].subtitleTimelineOffsetSeconds, 0);
  } finally {
    MockAVPlayer.prototype.load = originalLoad;
    MockAVPlayer.prototype.getDuration = originalGetDuration;
    MockAVPlayer.prototype.getStreams = originalGetStreams;
    MockAVPlayer.prototype.getExternalSubtitle = originalGetExternalSubtitle;
    await engine.destroy();
  }
});

test('MSE fallback reload maps target audio and external subtitles across newly allocated stream IDs', async () => {
  const players = [];
  const originalLoad = MockAVPlayer.prototype.load;
  const originalSelectAudio = MockAVPlayer.prototype.selectAudio;
  const originalIsMse = MockAVPlayer.prototype.isMSE;
  const originalGetExt = MockAVPlayer.prototype.getExternalSubtitle;
  const originalLoadExt = MockAVPlayer.prototype.loadExternalSubtitle;
  let extStreamId = 902;
  MockAVPlayer.nextStreams = tracks;
  MockAVPlayer.prototype.isMSE = function () { return !this.options?.checkUseMSE; };
  MockAVPlayer.prototype.getExternalSubtitle = function () {
    return this._extSubs || [];
  };
  MockAVPlayer.prototype.loadExternalSubtitle = async function (sub) {
    const id = extStreamId++;
    this._extSubs = [...(this._extSubs || []), { source: sub.source, lang: sub.lang, title: sub.title, streamId: id }];
    this.streams.push({ id, index: 99, mediaType: 'Subtitle', metadata: { language: sub.lang, title: sub.title }, codecparProxy: { codecId: 94225 } });
    return 0;
  };
  MockAVPlayer.prototype.load = async function (source, options) {
    players.push(this);
    this.loadOptions = options;
    if (players.length === 1) {
      this.streams = structuredClone(tracks);
    } else {
      // Simulate AVPlayer global stream ID reallocation on the non-MSE reload.
      this.streams = structuredClone(tracks).map(s => ({ ...s, id: s.id + 1000 }));
      this._extSubs = (options?.externalSubtitles || []).map((s, idx) => {
        const id = 2000 + idx;
        this.streams.push({ id, index: 50 + idx, mediaType: 'Subtitle', metadata: { language: s.lang, title: s.title }, codecparProxy: { codecId: 94225 } });
        return { ...s, streamId: id };
      });
    }
    this.emit(Events.LOADED);
  };
  MockAVPlayer.prototype.selectAudio = async function (id) {
    if (this.isMSE() && id === 99) throw new Error('select audio stream(3) not support mse');
    return originalSelectAudio.call(this, id);
  };
  const engine = new LibmediaEngine();
  const state = {};
  engine.attach({});
  engine.setEventListeners({ onStateChange: (partial) => Object.assign(state, partial) });
  try {
    await engine.load({ id: 'mse-ext-fallback', source: 'https://test.invalid/dual.mkv' });
    await engine.loadExternalSubtitle({ source: new File(['1\n00:00:00,000 --> 00:00:02,000\nHi'], 'hi.srt'), lang: 'eng', title: 'Hi' });
    players[0].currentTime = 30000n;
    await engine.selectAudioTrack(99);
    assert.equal(players.length, 2);
    assert.equal(players[1].audioId, 1099);
    assert.equal(players[1].subtitleId, 2000);
    assert.equal(state.selectedAudioTrackId, 1099);
    assert.equal(state.selectedSubtitleTrackId, 2000);
  } finally {
    MockAVPlayer.prototype.load = originalLoad;
    MockAVPlayer.prototype.selectAudio = originalSelectAudio;
    MockAVPlayer.prototype.isMSE = originalIsMse;
    MockAVPlayer.prototype.getExternalSubtitle = originalGetExt;
    MockAVPlayer.prototype.loadExternalSubtitle = originalLoadExt;
    await engine.destroy();
  }
});

test('MSE re-applies volume, mute, rate and aspect fit after play and emits duration on ended', async () => {
  const { engine, player, state } = await loaded();
  const applied = [];
  const origVol = player.setVolume.bind(player);
  const origRate = player.setPlaybackRate.bind(player);
  const origMode = player.setRenderMode.bind(player);
  player.isMSE = () => true;
  player.suspended = true;
  player.setVolume = (v) => { applied.push(['volume', v]); origVol(v); };
  player.setPlaybackRate = (r) => { applied.push(['rate', r]); origRate(r); };
  player.setRenderMode = (m) => { applied.push(['mode', m]); origMode(m); };
  try {
    engine.setMuted(true);
    engine.setAspectFit(true);
    engine.setPlaybackRate(5);
    assert.equal(state.playbackRate, 2);
    engine.setPlaybackRate(0.1);
    assert.equal(state.playbackRate, 0.5);
    await engine.seek(Number.NaN);
    await engine.play();
    assert.deepEqual(applied.slice(-3), [['volume', 0], ['rate', 0.5], ['mode', 1]]);
    const start = engine.lastProgressAt;
    engine.inspectProgress(start + 3500);
    assert.equal(state.status, 'buffering');
    player.emit(Events.ENDED);
    assert.equal(state.status, 'ended');
    assert.equal(state.currentTime, 120);
  } finally {
    await engine.destroy();
  }
});

test('HLS external subtitle avoids colliding with rendition index 0 and filters attached_pic video tracks', async () => {
  const { engine, player, state } = await loaded({
    streams: [
      ...tracks,
      { id: 200, index: 5, mediaType: 'Video', disposition: 0x0400, metadata: { title: 'cover.jpg' }, codecparProxy: { codecId: 7, width: 300, height: 300 } },
      { id: 0, index: 6, mediaType: 'Subtitle', metadata: { language: 'spa' }, codecparProxy: { codecId: 94225 } },
    ],
  });
  try {
    player.isHls = () => true;
    player.isDash = () => false;
    player.getExternalSubtitle = () => [{ source: 'https://test.invalid/spa.srt', streamId: 0 }];
    let selectedIndex = 0;
    player.getSubtitleList = async () => ({ list: [{ lang: 'eng', codec: 'webvtt' }, { lang: 'hin', codec: 'webvtt' }], selectedIndex });
    player.selectSubtitle = async (id) => { selectedIndex = id; player.subtitleId = id; };
    await engine.refreshAdaptiveSubtitles();
    assert.equal(state.videoTracks.length, 1);
    const renditionZero = state.subtitleTracks.find(t => t.language === 'eng');
    const externalZero = state.subtitleTracks.find(t => t.id === 0);
    assert.notEqual(renditionZero.id, externalZero.id);
    assert.equal(externalZero.external, true);
    assert.equal(renditionZero.external, false);
    await engine.selectSubtitleTrack(renditionZero.id);
    assert.equal(selectedIndex, 0);
  } finally {
    await engine.destroy();
  }
});

test('fresh load resets isSubtitleEnabled and failed load cleans up AVPlayer and progressTimer', async () => {
  const { engine, player } = await loaded();
  await engine.setSubtitleEnabled(false);
  const originalLoad = MockAVPlayer.prototype.load;
  MockAVPlayer.nextStreams = tracks;
  MockAVPlayer.prototype.load = async function () { throw new Error('boom'); };
  try {
    await assert.rejects(engine.load({ id: 'fail-cleanup', source: 'https://test.invalid/bad.mkv' }), /boom/);
    assert.equal(MockAVPlayer.latest.destroyed, true);
    assert.equal(engine.progressTimer, null);
    assert.equal(engine.isSubtitleEnabled, true);
    assert.equal(player.destroyed, true);
  } finally {
    MockAVPlayer.prototype.load = originalLoad;
    await engine.destroy();
  }
});

test('capabilities caches result and releases WebGL context', async () => {
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origNav = globalThis.navigator;
  let lost = 0;
  let created = 0;
  globalThis.window = { MediaSource: function () {}, AudioContext: function () {} };
  globalThis.document = {
    createElement: () => {
      created++;
      return {
        getContext: () => ({
          getExtension: (name) => name === 'WEBGL_lose_context' ? { loseContext: () => { lost++; } } : null,
        }),
      };
    },
  };
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
  try {
    const capsUrl = await sourceModule('../src/player/capabilities.ts');
    const { detectEnvironmentCapabilities } = await import(capsUrl);
    const a = detectEnvironmentCapabilities();
    const b = detectEnvironmentCapabilities();
    assert.equal(a, b);
    assert.equal(a.webgl, true);
    assert.equal(created, 1);
    assert.equal(lost, 1);
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
    if (origNav === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true });
  }
});

test('TorrentInput invokes onError and rethrows failure instead of returning EOF on mid-stream error', async () => {
  const torrentInputUrl = await sourceModule('../src/delivery/TorrentInput.ts', {
    '@libmedia/avplayer': dataUrl('export default { IOLoader: { CustomIOLoader: class {} } };'),
    './torrentSource': torrentSourceUrl,
    './TorrentStore': dataUrl('export class TorrentStore {}'),
  });
  const { TorrentInput } = await import(torrentInputUrl);
  const errors = [];
  const input = new TorrentInput('magnet:?xt=urn:btih:000', {}, 1000, 1000, (err) => errors.push(err));
  input.file = {
    name: 'video.mkv', path: 'video.mkv', length: 100,
    stream: () => ({ getReader: () => ({ read: async () => { throw new Error('peer dropped'); }, cancel: async () => {} }) }),
  };
  await assert.rejects(() => input.read(new Uint8Array(10)), /peer dropped/);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /peer dropped/);
});

test('HLS rendition index equal to an external stream ID selects the rendition, also when re-enabling', async () => {
  const { engine, player, state } = await loaded({
    streams: [...tracks, { id: 1, index: 5, mediaType: 'Subtitle', metadata: { language: 'spa' }, codecparProxy: { codecId: 94225 } }],
  });
  try {
    player.isHls = () => true;
    player.isDash = () => false;
    player.renditionIndex = 0;
    player.getExternalSubtitle = () => [{ source: 'https://test.invalid/spa.srt', streamId: 1 }];
    player.getSubtitleList = async () => ({ list: [{ lang: 'eng', codec: 'webvtt' }, { lang: 'hin', codec: 'webvtt' }], selectedIndex: player.renditionIndex });
    await engine.refreshAdaptiveSubtitles();
    const hindi = state.subtitleTracks.find(t => t.language === 'hin');
    assert.equal(hindi.id, 200001);
    await engine.selectSubtitleTrack(hindi.id);
    assert.equal(player.renditionIndex, 1);
    assert.notEqual(player.subtitleId, 1, 'external file was selected instead of the rendition');
    assert.equal(state.selectedSubtitleTrackId, 200001);
    assert.equal(state.error ?? null, null);
    player.calls.length = 0;
    await engine.setSubtitleEnabled(false);
    await engine.setSubtitleEnabled(true);
    assert.notEqual(player.subtitleId, 1, 're-enable selected the external file');
    assert.equal(player.renditionIndex, 1);
    assert.equal(state.selectedSubtitleTrackId, 200001);
    // The external file still uses the stream path.
    await engine.selectSubtitleTrack(1);
    assert.equal(player.subtitleId, 1);
    assert.equal(player.renditionIndex, 1);
  } finally {
    await engine.destroy();
  }
});

test('failed load does not report ended from the STOPPED event fired by destroy', async () => {
  MockAVPlayer.nextStreams = tracks;
  const originalLoad = MockAVPlayer.prototype.load;
  MockAVPlayer.prototype.load = async function () { throw new Error('boom'); };
  const engine = new LibmediaEngine();
  const statuses = [];
  engine.attach({});
  engine.setEventListeners({ onStateChange: (partial) => { if (partial.status) statuses.push(partial.status); } });
  try {
    await assert.rejects(engine.load({ id: 'fail', source: 'https://test.invalid/bad.mkv' }), /boom/);
    assert.equal(MockAVPlayer.latest.destroyCalls, 1);
    assert.equal(statuses.at(-1), 'error');
    assert.equal(statuses.includes('ended'), false);
  } finally {
    MockAVPlayer.prototype.load = originalLoad;
    await engine.destroy();
  }
});

test('a superseded load destroys its player once', async () => {
  MockAVPlayer.nextStreams = tracks;
  let open;
  MockAVPlayer.loadGate = new Promise((resolve) => { open = resolve; });
  const engine = new LibmediaEngine();
  engine.attach({});
  engine.setEventListeners({});
  try {
    const first = engine.load({ id: 'a', source: 'https://test.invalid/a.mkv' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const firstPlayer = MockAVPlayer.latest;
    const second = engine.load({ id: 'b', source: 'https://test.invalid/b.mkv' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    MockAVPlayer.loadGate = undefined;
    open();
    await Promise.all([first, second]);
    assert.equal(firstPlayer.destroyCalls, 1);
    assert.notEqual(MockAVPlayer.latest, firstPlayer);
    assert.equal(MockAVPlayer.latest.destroyed, undefined);
  } finally {
    MockAVPlayer.loadGate = undefined;
    await engine.destroy();
  }
});

test('teardown does not wait forever for a hung libmedia call', async () => {
  const { engine, player } = await loaded();
  const previous = LibmediaEngine.cleanupWaitMs;
  LibmediaEngine.cleanupWaitMs = 50;
  try {
    let hung = false;
    player.pause = () => { hung = true; return new Promise(() => {}); };
    void engine.pause().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(hung, true);
    const started = Date.now();
    await engine.unload();
    assert.equal(player.destroyCalls, 1);
    assert.ok(Date.now() - started < 2000);
  } finally {
    LibmediaEngine.cleanupWaitMs = previous;
    await engine.destroy();
  }
});

test('torrent open failure is reported to the host once', async () => {
  const failure = new Error('Torrent playback failed: no peers');
  const torrentEngineUrl = await sourceModule('../src/player/LibmediaEngine.ts', {
    '@libmedia/avplayer': mockUrl,
    '../core/playback-state': playbackStateUrl,
    './errors': errorsUrl,
    '../delivery/torrentSource': torrentSourceUrl,
    './capabilities': dataUrl('export const detectEnvironmentCapabilities = () => ({ webCodecs: true, audioWorklet: true });'),
    '../delivery/TorrentInput': dataUrl(`export class TorrentInput {
      constructor(source, options, a, b, onError) { this.onError = onError; }
      async open() { const error = globalThis.__vegaTorrentFailure; this.onError(error); throw error; }
      async stop() {}
    }`),
  });
  const { LibmediaEngine: TorrentEngine } = await import(torrentEngineUrl);
  globalThis.__vegaTorrentFailure = failure;
  const engine = new TorrentEngine();
  const errors = [];
  const errorStates = [];
  engine.attach({});
  engine.setEventListeners({
    onError: (error) => errors.push(error),
    onStateChange: (partial) => { if (partial.status === 'error') errorStates.push(partial); },
  });
  try {
    await assert.rejects(engine.load({ id: 't', source: 'magnet:?xt=urn:btih:0000000000000000000000000000000000000000' }), /no peers/);
    assert.equal(errors.length, 1);
    assert.equal(errorStates.length, 1);
  } finally {
    delete globalThis.__vegaTorrentFailure;
    await engine.destroy();
  }
});
