import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {subtitleTextToAss} from './subtitle-text.mjs';
import {readWasmErrorText} from './wasm-error-text.mjs';
const file=fileURLToPath(import.meta.resolve('@libmedia/avplayer'));
const source=fs.readFileSync(file,'utf8');
// Text cues may contain ASS overrides (e.g. SRT {\an8}). Use libmedia's
// own ASS text parser instead of declaring the whole cue a literal fragment.
const subtitleFile=path.join(path.dirname(file),'630.avplayer.js');
let subtitle=fs.readFileSync(subtitleFile,'utf8');
const plainText='Text:{raw:e,combined:e,parsed:[{tags:[],text:e,drawing:[]}]}}}webvtt2AssEvent';
const oldParsedText='Text:(0,u.r)(e.replace(/\\r?\\n/g,"\\\\N"))}}webvtt2AssEvent';
const parsedText=`Text:(0,u.r)((${subtitleTextToAss.toString()})(e))}}webvtt2AssEvent`;
if(!subtitle.includes(parsedText)){
 const previous=subtitle.includes(oldParsedText)?oldParsedText:plainText;
 if(subtitle.split(previous).length!==2)throw new Error('libmedia subtitle override patch does not match this version');
 subtitle=subtitle.replace(previous,parsedText);
 fs.writeFileSync(subtitleFile,subtitle);
}
// MKV LanguageIETF takes precedence over legacy Language. Some muxers only
// write LanguageIETF, which 1.3.1 otherwise discards as an unknown element.
const matroskaFile=path.join(path.dirname(file),'573.avplayer.js');
let matroska=fs.readFileSync(matroskaFile,'utf8');
const languageField='2274716:{type:7,filedName:"language"}';
const ietfField=languageField+',2274717:{type:7,filedName:"languageIETF"}';
const languageMetadata='t.language&&(d.metadata.language=t.language)';
const ietfMetadata='(t.languageIETF||t.language)&&(d.metadata.language=t.languageIETF||t.language)';
if(!matroska.includes(ietfField)){
 if(matroska.split(languageField).length!==2)throw new Error('libmedia MKV language field patch does not match this version');
 matroska=matroska.replace(languageField,ietfField);
}
if(!matroska.includes(ietfMetadata)){
 if(matroska.split(languageMetadata).length!==2)throw new Error('libmedia MKV language metadata patch does not match this version');
 matroska=matroska.replace(languageMetadata,ietfMetadata);
}
fs.writeFileSync(matroskaFile,matroska);
// libmedia 1.3.1 routes even independently loaded subtitle files through the
// HLS rendition selector. Keep external stream IDs on its existing file path.
const original='async selectSubtitle(e){if(this.isHls()||this.isDash()){';
const patched='async selectSubtitle(e){if((this.isHls()||this.isDash())&&!this.externalSubtitleTasks.some(t=>t.streamId===e)){';
if(!source.includes(patched)){
 if(source.split(original).length!==2)throw new Error('libmedia external subtitle patch does not match this version; review before upgrading');
 fs.writeFileSync(file,source.replace(original,patched));
}

const current=fs.readFileSync(file,'utf8');
const originalInfo='getExternalSubtitle(){return this.externalSubtitleTasks.map((e=>({source:e.source,lang:e.lang,title:e.title})))}';
const patchedInfo='getExternalSubtitle(){return this.externalSubtitleTasks.map((e=>({source:e.source,lang:e.lang,title:e.title,streamId:e.streamId})))}';
if(!current.includes(patchedInfo)){
 if(current.split(originalInfo).length!==2)throw new Error('libmedia external subtitle metadata patch does not match this version');
 fs.writeFileSync(file,current.replace(originalInfo,patchedInfo));
}

// Use the same resolved seek timestamp as the A/V pipelines. currentTime is
// read from asynchronously updated render statistics and may still be stale.
const seekSource=fs.readFileSync(file,'utf8');
const oldSeek='for(let e=0;e<this.externalSubtitleTasks.length;e++)await Le.DemuxerThread.seek(this.externalSubtitleTasks[e].taskId,this.currentTime,8);this.subtitleRender&&(this.subtitleRender.reset(),this.subtitleRender.start())}async seek(e)';
const newSeek='for(let subtitleIndex=0;subtitleIndex<this.externalSubtitleTasks.length;subtitleIndex++)await Le.DemuxerThread.seek(this.externalSubtitleTasks[subtitleIndex].taskId,a>=BigInt(0)?a>e?a:e:e,8);this.subtitleRender&&(this.subtitleRender.reset(),this.subtitleRender.start())}async seek(e)';
if(!seekSource.includes(newSeek)){
 if(seekSource.split(oldSeek).length!==2)throw new Error('libmedia external subtitle seek patch does not match this version');
 fs.writeFileSync(file,seekSource.replace(oldSeek,newSeek));
}

// 1.3.1 readCString advances the pointer while measuring, then reads after
// the terminator. Scope this correction to WASM exceptions, not every string.
const errorSource=fs.readFileSync(file,'utf8');
const oldWasmError='function S(e,t){throw new Error((0,l.lH)(t))}';
const newWasmError=`function S(e,t){const error=new Error((${readWasmErrorText.toString()})(t,address=>r.f[4](address)));error.code=e;throw error}`;
if(!errorSource.includes(newWasmError)){
 if(errorSource.split(oldWasmError).length!==2)throw new Error('libmedia WASM error text patch does not match this version');
 fs.writeFileSync(file,errorSource.replace(oldWasmError,newWasmError));
}

// Proxy URLs such as /api/proxy/media?token=... have an extensionless basename,
// which 1.3.1 treats as extension ".media" instead of sniffing #EXTM3U / <MPD.
let urlSource=fs.readFileSync(file,'utf8');
const oldSniff='l=i||o.qg(e).file.split(".").pop(),l&&!s.zy(d,l)||!/^https?/.test(u)||(l=await async function(e){';
const newSniff='l=(i||(o.qg(e).file.includes(".")?o.qg(e).file.split(".").pop():"")).toLowerCase(),l&&!s.zy(d,l)&&(l in r.$$||l in r.HR)||!/^https?/.test(u)||(l=await async function(e){';
if(!urlSource.includes(newSniff)){
 if(urlSource.split(oldSniff).length!==2)throw new Error('libmedia URL sniffing patch does not match this version');
 urlSource=urlSource.replace(oldSniff,()=>newSniff);
 fs.writeFileSync(file,urlSource);
}

// Allow selecting a supported subtitle stream even when play() did not
// initialize a default subtitle renderer, and guard codec support on switches.
let subSelectSource=fs.readFileSync(file,'utf8');
const oldSubCheck='const t=this.formatContext.streams.find((t=>t.id===e));if(this.selectedSubtitleStream&&t&&3===n.f[15](t.codecpar)&&t!==this.selectedSubtitleStream){';
const newSubCheck='const t=this.formatContext.streams.find((t=>t.id===e));if(this.selectedSubtitleStream&&this.subtitleRender&&t&&3===n.f[15](t.codecpar)&&this.isCodecIdSupported(n.f[15](t.codecpar+4),3)&&t!==this.selectedSubtitleStream){';
const oldSubElse='}else P.z3(`call selectSubtitle failed, id: ${e}, taskId: ${this.taskId}`,Ce,4125)}';
const newSubElse='}else if(!this.selectedSubtitleStream&&t&&3===n.f[15](t.codecpar)&&this.isCodecIdSupported(n.f[15](t.codecpar+4),3)&&(6===this.status||8===this.status||9===this.status)){if(10===this.status)return void P.R8(`player is changing now, taskId: ${this.taskId}`,Ce,4077);this.lastStatus=this.status,this.status=10,this.fire(Ae.CHANGING,[3,t.id,-1]);const i=this.externalSubtitleTasks.find((e=>e.streamId===t.id));await this.createSubtitleRender(t,i?i.taskId:this.subtitleTaskId||this.taskId),i&&await Le.DemuxerThread.seek(i.taskId,this.currentTime,8,t.index),this.subtitleRender&&this.subtitleRender.start(),this.status=this.lastStatus,this.fire(Ae.CHANGED,[3,t.id,-1])}else P.z3(`call selectSubtitle failed, id: ${e}, taskId: ${this.taskId}`,Ce,4125)}';
let subChanged=false;
if(!subSelectSource.includes(newSubCheck)){
 if(subSelectSource.split(oldSubCheck).length!==2)throw new Error('libmedia subtitle guard patch does not match this version');
 subSelectSource=subSelectSource.replace(oldSubCheck,()=>newSubCheck);
 subChanged=true;
}
if(!subSelectSource.includes(newSubElse)){
 if(subSelectSource.split(oldSubElse).length!==2)throw new Error('libmedia subtitle lazy init patch does not match this version');
 subSelectSource=subSelectSource.replace(oldSubElse,()=>newSubElse);
 subChanged=true;
}
if(subChanged)fs.writeFileSync(file,subSelectSource);
