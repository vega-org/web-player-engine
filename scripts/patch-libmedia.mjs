import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {subtitleTextToAss} from './subtitle-text.mjs';
import {readWasmErrorText} from './wasm-error-text.mjs';
// VEGA_LIBMEDIA_DIST may name another @libmedia/avplayer dist/esm directory
// (used by tests to patch a pristine copy instead of node_modules).
const file=process.env.VEGA_LIBMEDIA_DIST?path.join(path.resolve(process.env.VEGA_LIBMEDIA_DIST),'avplayer.js'):fileURLToPath(import.meta.resolve('@libmedia/avplayer'));
// Text cues may contain ASS overrides (e.g. SRT {\an8}). Use libmedia's
// own ASS text parser instead of declaring the whole cue a literal fragment.
const subtitleFile=path.join(path.dirname(file),'630.avplayer.js');
let subtitle=fs.readFileSync(subtitleFile,'utf8');
let subtitleChanged=false;
const plainText='Text:{raw:e,combined:e,parsed:[{tags:[],text:e,drawing:[]}]}}}webvtt2AssEvent';
const oldParsedText='Text:(0,u.r)(e.replace(/\\r?\\n/g,"\\\\N"))}}webvtt2AssEvent';
const parsedText=`Text:(0,u.r)((${subtitleTextToAss.toString()})(e))}}webvtt2AssEvent`;
if(!subtitle.includes(parsedText)){
 // An older or differently line-ended subtitleTextToAss may already be injected.
 const injected=subtitle.match(/Text:\(0,u\.r\)\(\(function subtitleTextToAss\(text\) \{[\s\S]*?\}\)\(e\)\)\}\}webvtt2AssEvent/g);
 const previous=injected?.length===1?injected[0]:subtitle.includes(oldParsedText)?oldParsedText:plainText;
 if(subtitle.split(previous).length!==2)throw new Error('libmedia subtitle override patch does not match this version');
 subtitle=subtitle.replace(previous,()=>parsedText);
 subtitleChanged=true;
}
// Avoid double-decoding HTML entities in webvtt2AssEvent (which previously
// decoded entities via B and then delegated into text2AssEvent).
const oldWebvtt='webvtt2AssEvent(e,t,s){for(let t=0;t<B.length;t++)e=e.replace(B[t].reg,B[t].value);return this.text2AssEvent(e,t,s)}';
const newWebvtt='webvtt2AssEvent(e,t,s){e=e.replace(/<\\s*(\\/?)\\s*(i|b|u|s)\\s*>/gi,((e,t,s)=>`{\\\\${s.toLowerCase()}${t?0:1}}`)).replace(/(<br\\s*\\/?>)|\\r?\\n/gi,"\\\\N").replace(/&(lt|gt|amp|quot|apos|nbsp|lrm|rlm|#39);/gi,((e,t)=>({lt:"<",gt:">",amp:"&",quot:\'"\',apos:"\'",nbsp:"\\\\h",lrm:"",rlm:"","#39":"\'"}[t.toLowerCase()])));return{type:1,ReadOrder:0,Layer:0,Start:t,End:s,Style:"Default",Name:"",MarginL:0,MarginR:0,MarginV:0,Text:(0,u.r)(e)}}';
if(!subtitle.includes(newWebvtt)){
 if(subtitle.split(oldWebvtt).length!==2)throw new Error('libmedia webvtt entity patch does not match this version');
 subtitle=subtitle.replace(oldWebvtt,()=>newWebvtt);
 subtitleChanged=true;
}
if(subtitleChanged)fs.writeFileSync(subtitleFile,subtitle);
// MKV LanguageIETF takes precedence over legacy Language. Some muxers only
// write LanguageIETF, which 1.3.1 otherwise discards as an unknown element.
const matroskaFile=path.join(path.dirname(file),'573.avplayer.js');
let matroska=fs.readFileSync(matroskaFile,'utf8');
const languageField='2274716:{type:7,filedName:"language"}';
const ietfField=languageField+',2274717:{type:7,filedName:"languageIETF"}';
const languageMetadata='t.language&&(d.metadata.language=t.language)';
const ietfMetadata='(t.languageIETF||t.language)&&(d.metadata.language=t.languageIETF||t.language)';
let matroskaChanged=false;
if(!matroska.includes(ietfField)){
 if(matroska.split(languageField).length!==2)throw new Error('libmedia MKV language field patch does not match this version');
 matroska=matroska.replace(languageField,ietfField);
 matroskaChanged=true;
}
if(!matroska.includes(ietfMetadata)){
 if(matroska.split(languageMetadata).length!==2)throw new Error('libmedia MKV language metadata patch does not match this version');
 matroska=matroska.replace(languageMetadata,ietfMetadata);
 matroskaChanged=true;
}
if(matroskaChanged)fs.writeFileSync(matroskaFile,matroska);

let avplayer=fs.readFileSync(file,'utf8');
let avplayerChanged=false;
// Each patch is skipped when its replacement is already present, otherwise the
// first matching pattern (pristine or an older Vega patch) is replaced once.
// Order patterns from most- to least-specific: a later pattern may be a
// substring of an earlier one.
const patchAvplayer=(label,patterns,replacement,replaceAll=false)=>{
 if(avplayer.includes(replacement)&&!replaceAll)return;
 const list=Array.isArray(patterns)?patterns:[patterns];
 for(const pat of list){
  if(pat===replacement)return;
  const count=avplayer.split(pat).length-1;
  if(count===0)continue;
  if(!replaceAll&&count!==1)throw new Error(`libmedia ${label} patch matched ${count} times`);
  avplayer=replaceAll?avplayer.replaceAll(pat,()=>replacement):avplayer.replace(pat,()=>replacement);
  avplayerChanged=true;
  return;
 }
 if(!replaceAll||!avplayer.includes(replacement))throw new Error(`libmedia ${label} patch does not match this version; review before upgrading`);
};

// libmedia 1.3.1 routes even independently loaded subtitle files through the
// HLS rendition selector. An optional second argument makes the route
// explicit: true = HLS/DASH rendition index, false = stream ID (external or
// demuxed). Omitted keeps the external-stream-ID heuristic for old callers.
patchAvplayer(
 'external subtitle routing',
 [
  'async selectSubtitle(e){if((this.isHls()||this.isDash())&&!this.externalSubtitleTasks.some(t=>t.streamId===e)){',
  'async selectSubtitle(e){if(this.isHls()||this.isDash()){',
 ],
 'async selectSubtitle(e,vegaRendition){if((this.isHls()||this.isDash())&&(!0===vegaRendition||void 0===vegaRendition&&!this.externalSubtitleTasks.some(t=>t.streamId===e))){',
);

patchAvplayer(
 'external subtitle metadata',
 'getExternalSubtitle(){return this.externalSubtitleTasks.map((e=>({source:e.source,lang:e.lang,title:e.title})))}',
 'getExternalSubtitle(){return this.externalSubtitleTasks.map((e=>({source:e.source,lang:e.lang,title:e.title,streamId:e.streamId})))}',
);

// Use the same resolved seek timestamp as the A/V pipelines and subtract the
// active subtitle delay so external demuxers do not skip cues on delay/PTS.
patchAvplayer(
 'external subtitle seek',
 [
  'for(let e=0;e<this.externalSubtitleTasks.length;e++)await Le.DemuxerThread.seek(this.externalSubtitleTasks[e].taskId,this.currentTime,8);this.subtitleRender&&(this.subtitleRender.reset(),this.subtitleRender.start())}async seek(e)',
  'for(let subtitleIndex=0;subtitleIndex<this.externalSubtitleTasks.length;subtitleIndex++)await Le.DemuxerThread.seek(this.externalSubtitleTasks[subtitleIndex].taskId,a>=BigInt(0)?a>e?a:e:e,8);this.subtitleRender&&(this.subtitleRender.reset(),this.subtitleRender.start())}async seek(e)',
 ],
 'for(let subtitleIndex=0;subtitleIndex<this.externalSubtitleTasks.length;subtitleIndex++){const subTarget=(a>=BigInt(0)?a>e?a:e:e)-(this.subtitleRender?this.subtitleRender.getDelay():BigInt(0));await Le.DemuxerThread.seek(this.externalSubtitleTasks[subtitleIndex].taskId,subTarget>BigInt(0)?subTarget:BigInt(0),8)}this.subtitleRender&&(this.subtitleRender.reset(),this.subtitleRender.start())}async seek(e)',
);

// 1.3.1 readCString advances the pointer while measuring, then reads after
// the terminator. Scope this correction to WASM exceptions, not every string.
patchAvplayer(
 'WASM error text',
 [
  // An older or differently line-ended readWasmErrorText may already be injected.
  ...(avplayer.match(/function S\(e,t\)\{const error=new Error\(\(function readWasmErrorText\([\s\S]*?\)\(t,address=>r\.f\[4\]\(address\)\)\);error\.code=e;throw error\}/g)??[]).slice(0,1),
  'function S(e,t){throw new Error((0,l.lH)(t))}',
 ],
 `function S(e,t){const error=new Error((${readWasmErrorText.toString()})(t,address=>r.f[4](address)));error.code=e;throw error}`,
);

// Proxy URLs such as /api/proxy/media?token=... have an extensionless basename,
// which 1.3.1 treats as extension ".media" instead of sniffing #EXTM3U / <MPD.
patchAvplayer(
 'URL sniffing',
 'l=i||o.qg(e).file.split(".").pop(),l&&!s.zy(d,l)||!/^https?/.test(u)||(l=await async function(e){',
 'l=(i||(o.qg(e).file.includes(".")?o.qg(e).file.split(".").pop():"")).toLowerCase(),l&&!s.zy(d,l)&&(l in r.$$||l in r.HR)||!/^https?/.test(u)||(l=await async function(e){',
);

// Resolve pending smooth-switch promises whenever changingStreamPending is cleared.
patchAvplayer(
 'changingStreamPending resolve',
 'this.changingStreamPending.length=0',
 'this.changingStreamPending.splice(0).forEach((e=>{var t;null===(t=e.pending)||void 0===t||t.resolve()}))',
 true,
);

// Fix replayTo external subtitle index bug and honor subtitle delay.
patchAvplayer(
 'replayTo external subtitle',
 'this.subtitleRender)for(let t=0;t<this.externalSubtitleTasks.length;t++)await Le.DemuxerThread.seek(this.externalSubtitleTasks[0].taskId,e,8)',
 'this.subtitleRender)for(let t=0;t<this.externalSubtitleTasks.length;t++){const subTarget=e-this.subtitleRender.getDelay();await Le.DemuxerThread.seek(this.externalSubtitleTasks[t].taskId,subTarget>BigInt(0)?subTarget:BigInt(0),8)}',
);

// Honor subtitle delay when re-enabling external subtitles.
patchAvplayer(
 'setSubtitleEnable external seek',
 'e&&Le.DemuxerThread.seek(e.taskId,this.currentTime,8),this.subtitleRender.reset()',
 'e&&Le.DemuxerThread.seek(e.taskId,(()=>{const t=this.currentTime-this.subtitleRender.getDelay();return t>BigInt(0)?t:BigInt(0)})(),8),this.subtitleRender.reset()',
);

// Refill external subtitle cues when manual subtitle delay changes.
patchAvplayer(
 'setSubtitleDelay external seek',
 'setSubtitleDelay(e){this.subtitleRender&&this.getSubtitleDelay()!==e&&(this.subtitleRender.setDelay(BigInt(0|e)),P.pq(`set subtitle delay ${e}`,Ce,3548),this.fire(Ae.SUBTITLE_DELAY_CHANGE,[e]))}',
 'setSubtitleDelay(e){if(this.subtitleRender&&this.getSubtitleDelay()!==e){const d=BigInt(0|e);this.subtitleRender.setDelay(d);const ext=this.selectedSubtitleStream&&this.externalSubtitleTasks.find((t=>t.streamId===this.selectedSubtitleStream.id));if(ext){const target=this.currentTime-d;Le.DemuxerThread.seek(ext.taskId,target>BigInt(0)?target:BigInt(0),8).then((()=>{this.subtitleRender&&(this.subtitleRender.reset(),this.subtitleRender.start())})).catch((()=>{}))}P.pq(`set subtitle delay ${e}`,Ce,3548),this.fire(Ae.SUBTITLE_DELAY_CHANGE,[e])}}',
);

// Apply initial volume and renderMode as soon as MSE creates its media element.
patchAvplayer(
 'playUseMSE initial volume and renderMode',
 'if(a?this.createVideo():this.createAudio(),o){',
 'if(a?this.createVideo():this.createAudio(),(this.video||this.audio)&&((this.video||this.audio).volume=(0,C.A)(this.volume,0,1)),this.video&&(this.video.style["object-fit"]=Be[this.renderMode]),o){',
);

// Reconnect subtitleRender from external subtitles back to HLS/DASH renditions,
// guard codec support, allow lazy subtitle initialization, honor delay on
// external subtitle switch, and always restore status from 10 in finally.
const oldHlsSubBlock='const{selectedIndex:t}=await Le.IOThread.getSubtitleList(this.taskId);this.lastStatus=this.status,this.status=10,this.fire(Ae.CHANGING,[3,e,t]),await Le.IOThread.selectSubtitle(this.taskId,e),this.subtitleTaskId&&await Le.DemuxerThread.seek(this.subtitleTaskId,this.currentTime,16),this.subtitleRender&&(this.subtitleRender.reset(),this.subtitleRender.start()),this.status=this.lastStatus,this.fire(Ae.CHANGED,[3,e,t])';
const newHlsSubBlock='const{selectedIndex:t}=await Le.IOThread.getSubtitleList(this.taskId);this.lastStatus=this.status,this.status=10,this.fire(Ae.CHANGING,[3,e,t]);try{await Le.IOThread.selectSubtitle(this.taskId,e);if(this.subtitleRender&&this.selectedSubtitleStream&&this.externalSubtitleTasks.some((t=>t.streamId===this.selectedSubtitleStream.id))){const inner=this.formatContext.streams.find((s=>3===n.f[15](s.codecpar)&&!this.externalSubtitleTasks.some((t=>t.streamId===s.id))));inner&&(this.selectedSubtitleStream=inner,this.subtitleRender.reopenDecoder(inner.codecpar),this.subtitleRender.setDemuxTask(this.subtitleTaskId||this.taskId))}this.subtitleTaskId&&await Le.DemuxerThread.seek(this.subtitleTaskId,this.currentTime,16),this.subtitleRender&&(this.subtitleRender.reset(),this.subtitleRender.start()),this.fire(Ae.CHANGED,[3,e,t])}finally{this.status=this.lastStatus}';
patchAvplayer('HLS subtitle reconnect and finally', oldHlsSubBlock, newHlsSubBlock);

const oldSubCheck='const t=this.formatContext.streams.find((t=>t.id===e));if(this.selectedSubtitleStream&&t&&3===n.f[15](t.codecpar)&&t!==this.selectedSubtitleStream){';
const newSubCheck='const t=this.formatContext.streams.find((t=>t.id===e));if(this.selectedSubtitleStream&&this.subtitleRender&&t&&3===n.f[15](t.codecpar)&&this.isCodecIdSupported(n.f[15](t.codecpar+4),3)&&t!==this.selectedSubtitleStream){';
patchAvplayer('subtitle guard', oldSubCheck, newSubCheck);

// The pristine body follows `fire(CHANGING...),`; an intermediate Vega patch
// left `,try{` there (a syntax error), so repair that form as well.
const oldSubSwitchBody='this.subtitleRender.reopenDecoder(t.codecpar);const i=this.externalSubtitleTasks.find((e=>e.streamId===t.id));i?(this.subtitleRender.setDemuxTask(i.taskId),this.subtitleRender.reset(),await Le.DemuxerThread.seek(i.taskId,this.currentTime,8,t.index)):(this.subtitleRender.setDemuxTask(this.taskId),-1===this.lastSelectedInnerSubtitleStreamIndex?await Le.DemuxerThread.connectStreamTask.transfer(this.subtitleRender.getDemuxerPort(this.taskId)).invoke(this.taskId,t.index,this.subtitleRender.getDemuxerPort(this.taskId)):await Le.DemuxerThread.changeConnectStream(this.taskId,t.index,this.lastSelectedInnerSubtitleStreamIndex,!1),this.externalSubtitleTasks.find((e=>e.streamId===this.selectedSubtitleStream.id))&&this.subtitleRender.reset(),this.lastSelectedInnerSubtitleStreamIndex=t.index),this.subtitleRender&&this.subtitleRender.start(),P.pq(`changed selected subtitle stream, from ${this.selectedSubtitleStream.id} to ${t.id}, taskId: ${this.taskId}`,Ce,4117),this.selectedSubtitleStream=t,this.status=this.lastStatus,this.fire(Ae.CHANGED,[3,t.id,e])';
const newSubSwitchBody='try{this.subtitleRender.reopenDecoder(t.codecpar);const i=this.externalSubtitleTasks.find((e=>e.streamId===t.id));if(i){this.subtitleRender.setDemuxTask(i.taskId),this.subtitleRender.reset();const subTarget=this.currentTime-this.subtitleRender.getDelay();await Le.DemuxerThread.seek(i.taskId,subTarget>BigInt(0)?subTarget:BigInt(0),8,t.index)}else{this.subtitleRender.setDemuxTask(this.taskId),-1===this.lastSelectedInnerSubtitleStreamIndex?await Le.DemuxerThread.connectStreamTask.transfer(this.subtitleRender.getDemuxerPort(this.taskId)).invoke(this.taskId,t.index,this.subtitleRender.getDemuxerPort(this.taskId)):await Le.DemuxerThread.changeConnectStream(this.taskId,t.index,this.lastSelectedInnerSubtitleStreamIndex,!1),this.externalSubtitleTasks.find((e=>e.streamId===this.selectedSubtitleStream.id))&&this.subtitleRender.reset(),this.lastSelectedInnerSubtitleStreamIndex=t.index}this.subtitleRender&&this.subtitleRender.start(),P.pq(`changed selected subtitle stream, from ${this.selectedSubtitleStream.id} to ${t.id}, taskId: ${this.taskId}`,Ce,4117),this.selectedSubtitleStream=t,this.fire(Ae.CHANGED,[3,t.id,e])}finally{this.status=this.lastStatus}';
patchAvplayer('subtitle switch delay and finally', [`,${oldSubSwitchBody}`, `,${newSubSwitchBody}`], `;${newSubSwitchBody}`);

// oldSubElse is a suffix of midSubElse (the older Vega patch): try mid first
// so an old-patched dist is upgraded instead of gaining a second branch.
const oldSubElse='}else P.z3(`call selectSubtitle failed, id: ${e}, taskId: ${this.taskId}`,Ce,4125)}';
const midSubElse='}else if(!this.selectedSubtitleStream&&t&&3===n.f[15](t.codecpar)&&this.isCodecIdSupported(n.f[15](t.codecpar+4),3)&&(6===this.status||8===this.status||9===this.status)){if(10===this.status)return void P.R8(`player is changing now, taskId: ${this.taskId}`,Ce,4077);this.lastStatus=this.status,this.status=10,this.fire(Ae.CHANGING,[3,t.id,-1]);const i=this.externalSubtitleTasks.find((e=>e.streamId===t.id));await this.createSubtitleRender(t,i?i.taskId:this.subtitleTaskId||this.taskId),i&&await Le.DemuxerThread.seek(i.taskId,this.currentTime,8,t.index),this.subtitleRender&&this.subtitleRender.start(),this.status=this.lastStatus,this.fire(Ae.CHANGED,[3,t.id,-1])}else P.z3(`call selectSubtitle failed, id: ${e}, taskId: ${this.taskId}`,Ce,4125)}';
const newSubElse='}else if(!this.selectedSubtitleStream&&t&&3===n.f[15](t.codecpar)&&this.isCodecIdSupported(n.f[15](t.codecpar+4),3)&&(6===this.status||8===this.status||9===this.status)){if(10===this.status)return void P.R8(`player is changing now, taskId: ${this.taskId}`,Ce,4077);this.lastStatus=this.status,this.status=10,this.fire(Ae.CHANGING,[3,t.id,-1]);try{const i=this.externalSubtitleTasks.find((e=>e.streamId===t.id));await this.createSubtitleRender(t,i?i.taskId:this.subtitleTaskId||this.taskId);if(i){const subTarget=this.currentTime-(this.subtitleRender?this.subtitleRender.getDelay():BigInt(0));await Le.DemuxerThread.seek(i.taskId,subTarget>BigInt(0)?subTarget:BigInt(0),8,t.index)}this.subtitleRender&&this.subtitleRender.start(),this.fire(Ae.CHANGED,[3,t.id,-1])}finally{this.status=this.lastStatus}}else P.z3(`call selectSubtitle failed, id: ${e}, taskId: ${this.taskId}`,Ce,4125)}';
patchAvplayer('subtitle lazy init delay and finally', [midSubElse, oldSubElse], newSubElse);

// loadExternalSubtitle seeks a newly added file to the raw clock; subtract the
// active subtitle delay like the other external seeks.
patchAvplayer(
 'loadExternalSubtitle delay seek',
 'c&&await Le.DemuxerThread.seek(t,this.currentTime,8),c&&!this.subtitleRender',
 'c&&await Le.DemuxerThread.seek(t,(()=>{const x=this.currentTime-(this.subtitleRender?this.subtitleRender.getDelay():BigInt(0));return x>BigInt(0)?x:BigInt(0)})(),8),c&&!this.subtitleRender',
);

if(avplayerChanged)fs.writeFileSync(file,avplayer);
