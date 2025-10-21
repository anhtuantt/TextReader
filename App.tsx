// App.tsx — Large-file safe Text→Speech with continuous LIVE mode
// - Streams big files in base64 blocks, trims incomplete UTF-8 at block edges (no "Invalid byte index")
// - 1000-char chunks
// - Continuous LIVE TTS chaining with global listeners (no gaps)
// - Cached audio if TTS.synthesizeToFile exists; otherwise LIVE TTS.speak
// - Remembers last file/chunk/position/rate
// - Speed control; seek in FILE mode; foreground-only (KeepAwake)

import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  Alert, Linking, Platform, SafeAreaView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';

import KeepAwake from 'react-native-keep-awake';
import Sound from 'react-native-sound';
import Slider from '@react-native-community/slider';
import DocumentPicker, {types as DocTypes} from 'react-native-document-picker';
import RNFS from 'react-native-fs';
import AsyncStorage from '@react-native-async-storage/async-storage';
import TTS from 'react-native-tts';

// ===== Config =====
const TTS_LANG = 'vi-VN';             // change to 'en-US' etc.
const CHUNK_SIZE = 1000;              // your requested size
const READ_BLOCK_BYTES = 64 * 1024;   // 64KB raw bytes per read

const CACHE_DIR = `${RNFS.CachesDirectoryPath}/TextReaderCache`;
const AS_KEY_FILEPATH = 'reader:filePath';
const AS_KEY_CHUNK_INDEX = 'reader:chunkIndex';
const AS_KEY_POSITION_SEC = 'reader:position';
const AS_KEY_RATE = 'reader:rate';
const DEFAULT_RATE = 1.0; // 0.5–2.0

// ===== Utils =====
const clamp = (n:number,a:number,b:number)=>Math.max(a,Math.min(b,n));
const titleFromPath = (p?:string|null)=>!p?'—':decodeURIComponent((p.replace(/^file:\/\//,'').split(/[\/\\]/).pop()||'—'));
const hashKey = (s:string)=>{let h=0; for(let i=0;i<s.length;i++) h=(h<<5)-h+s.charCodeAt(i)|0; return Math.abs(h).toString(36);};
async function ensureDir(path:string){try{const e=await RNFS.exists(path); if(!e) await RNFS.mkdir(path);}catch{}}

// Sentence-aware split, with hard cap at CHUNK_SIZE
function splitSentenceAwareIntoChunks(text: string, maxChars = CHUNK_SIZE): string[] {
  const chunks: string[] = [];
  const parts = text.replace(/\r/g, '').split(/(?<=[\.\?!…])\s+/);
  let cur = '';
  for (const s of parts) {
    const next = cur ? `${cur} ${s}` : s;
    if (next.length > maxChars) {
      if (cur.trim()) chunks.push(cur.trim());
      if (s.length > maxChars) {
        for (let i = 0; i < s.length; i += maxChars) chunks.push(s.slice(i, i + maxChars));
        cur = '';
      } else cur = s;
    } else cur = next;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

// ===== Tiny base64 → Uint8Array (no Buffer, no deps) =====
const _b64chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const _b64rev = new Uint8Array(256);
for (let i = 0; i < _b64rev.length; i++) _b64rev[i] = 255;
for (let i = 0; i < _b64chars.length; i++) _b64rev[_b64chars.charCodeAt(i)] = i;

function base64ToBytes(b64: string): Uint8Array {
  b64 = b64.replace(/\s+/g, '');
  const len = b64.length;
  if (len === 0) return new Uint8Array(0);

  let pad = 0;
  if (b64.endsWith('==')) pad = 2;
  else if (b64.endsWith('=')) pad = 1;

  const outLen = ((len >> 2) * 3) - pad;
  const out = new Uint8Array(outLen);

  let o = 0;
  for (let i = 0; i < len; i += 4) {
    const c1 = _b64rev[b64.charCodeAt(i)];
    const c2 = _b64rev[b64.charCodeAt(i+1)];
    const c3 = _b64rev[b64.charCodeAt(i+2)];
    const c4 = _b64rev[b64.charCodeAt(i+3)];
    const triple = (c1 << 18) | (c2 << 12) | ((c3 & 63) << 6) | (c4 & 63);
    if (o < outLen) out[o++] = (triple >> 16) & 0xFF;
    if (o < outLen) out[o++] = (triple >> 8) & 0xFF;
    if (o < outLen) out[o++] = triple & 0xFF;
  }
  return out;
}

// Find the last valid UTF-8 boundary in `bytes`. Return { lastGood, leftoverCount }.
function findUtf8Cut(bytes: Uint8Array): { lastGood: number; leftoverCount: number } {
  const n = bytes.length;
  if (n === 0) return { lastGood: 0, leftoverCount: 0 };
  let i = n - 1;
  let cont = 0;
  while (i >= 0 && (bytes[i] & 0xC0) === 0x80) { cont++; i--; }
  if (i < 0) return { lastGood: 0, leftoverCount: n }; // all continuation

  const lead = bytes[i];
  let expected = 0;
  if ((lead & 0x80) === 0x00) expected = 1;
  else if ((lead & 0xE0) === 0xC0) expected = 2;
  else if ((lead & 0xF0) === 0xE0) expected = 3;
  else if ((lead & 0xF8) === 0xF0) expected = 4;
  else return { lastGood: i, leftoverCount: n - i };

  const actual = (n - i);
  if (actual >= expected) return { lastGood: n, leftoverCount: 0 };
  return { lastGood: i, leftoverCount: actual };
}

const textDecoder: any =
  typeof (global as any).TextDecoder === 'function'
    ? new (global as any).TextDecoder('utf-8')
    : null;

function utf8BytesToString(bytes: Uint8Array): string {
  if (textDecoder) return textDecoder.decode(bytes);
  // Fallback: binary string -> utf8
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  try { return decodeURIComponent(escape(s)); } catch { return s; }
}

// ===== TTS init & helpers =====
async function initTTS(){
  try{ await TTS.getInitStatus(); }catch{}
  try{ await TTS.setDefaultLanguage(TTS_LANG); }catch{}
  try{
    const engines = await TTS.engines();
    const google = engines?.find((e:any)=>e?.name?.toLowerCase().includes('google'));
    if (google?.name) await TTS.setDefaultEngine(google.name);
  }catch{}
}
function ttsRateForPlatform(rate:number){
  const r = clamp(rate, 0.5, 2.0);
  return Platform.OS === 'ios' ? clamp((r - 0.5) / 1.5, 0, 1) : r;
}
const HAS_SYNTH_TO_FILE: boolean = typeof (TTS as any).synthesizeToFile === 'function';

async function synthesizeChunkToFile(text:string, rate:number): Promise<string> {
  await ensureDir(CACHE_DIR);
  const sig = `${hashKey(text)}_${Math.round(rate*100)}`;
  const out = `${CACHE_DIR}/${sig}.wav`;
  if (await RNFS.exists(out)) return out;
  await initTTS();
  try { await TTS.setDefaultRate(ttsRateForPlatform(rate), true); } catch {}
  // @ts-ignore
  await (TTS as any).synthesizeToFile({ text, filePath: out });
  return out;
}

// ===== Large file: robust copy & UTF-8-safe split =====
async function copyPickedToCache(srcUri: string, nameHint = 'text.txt'): Promise<string> {
  const safe = `${Date.now()}-${(nameHint || 'text.txt').replace(/[^\w.\-]+/g, '_')}`;
  const dest = `${RNFS.CachesDirectoryPath}/${safe}`;
  await RNFS.copyFile(srcUri, dest); // streams via ContentResolver for content://
  return dest;
}

async function splitLargeFileIntoChunks(filePath: string, maxChars = CHUNK_SIZE): Promise<string[]> {
  const stat = await RNFS.stat(filePath);
  const fileSize = Number(stat.size || 0);
  const chunks: string[] = [];

  let pos = 0;
  let carry = new Uint8Array(0);
  let sentenceBuffer = '';

  const flush = (text: string, full = false) => {
    const parts = text.split(/(?<=[\.\?!…])\s+/);
    sentenceBuffer = parts.pop() ?? '';
    for (const seg of parts) {
      const s = seg.trim();
      if (!s) continue;
      if (s.length <= maxChars) chunks.push(s);
      else for (let i = 0; i < s.length; i += maxChars) chunks.push(s.slice(i, i + maxChars));
    }
    if (full) {
      const tail = sentenceBuffer.trim();
      if (tail) {
        if (tail.length <= maxChars) chunks.push(tail);
        else for (let i = 0; i < tail.length; i += maxChars) chunks.push(tail.slice(i, i + maxChars));
      }
      sentenceBuffer = '';
    }
  };

  while (pos < fileSize) {
    const len = Math.min(READ_BLOCK_BYTES, fileSize - pos);
    const b64 = await RNFS.read(filePath, len, pos, 'base64');
    pos += len;

    const bytesBlock = base64ToBytes(b64);

    // merge carry + current block
    const merged = new Uint8Array(carry.length + bytesBlock.length);
    merged.set(carry, 0);
    merged.set(bytesBlock, carry.length);

    // cut at valid UTF-8 boundary
    const cut = findUtf8Cut(merged);
    const valid = merged.subarray(0, cut.lastGood);
    carry = cut.leftoverCount ? merged.subarray(cut.lastGood) : new Uint8Array(0);

    if (valid.length) {
      const text = utf8BytesToString(valid);
      flush(sentenceBuffer + text, false);
    }
  }

  // Flush any leftover bytes & buffer
  if (carry.length) {
    const text = utf8BytesToString(carry);
    flush(sentenceBuffer + text, true);
  } else {
    flush(sentenceBuffer, true);
  }

  return chunks;
}

// ===== Component =====
type PlayerState='idle'|'loading'|'playing'|'paused'|'stopped'|'error';

export default function App(){
  const [status,setStatus]=useState<PlayerState>('idle');
  const [rate,setRate]=useState<number>(DEFAULT_RATE);
  const [filePath,setFilePath]=useState<string|null>(null);
  const [chunks,setChunks]=useState<string[]>([]);
  const [chunkIndex,setChunkIndex]=useState<number>(0);
  const [position,setPosition]=useState<number>(0);
  const [duration,setDuration]=useState<number>(0);

  // FILE mode refs
  const soundRef=useRef<Sound|null>(null);
  const timerRef=useRef<NodeJS.Timer|null>(null);

  // LIVE mode refs + continuous chaining
  const speakingRef=useRef(false);
  const cancelTokenRef=useRef(0);
  const chunksRef = useRef<string[]>([]);
  const currentIndexRef = useRef<number>(0);
  const livePlayingRef = useRef<boolean>(false);

  // mirror state into refs for listener loop
  useEffect(()=>{ chunksRef.current = chunks; }, [chunks]);
  useEffect(()=>{ currentIndexRef.current = chunkIndex; }, [chunkIndex]);

  useEffect(()=>{KeepAwake.activate(); return()=>{KeepAwake.deactivate(); stopTimer(); releaseSound(); if(speakingRef.current) TTS.stop();};},[]);

  // One-time TTS init and global listeners for continuous LIVE mode
  useEffect(() => {
    let mounted = true;

    const init = async () => {
      try {
        await TTS.getInitStatus();
        try { await TTS.setDefaultLanguage(TTS_LANG); } catch {}
        try {
          const engines = await TTS.engines();
          const google = engines?.find((e:any)=>e?.name?.toLowerCase().includes('google'));
          if (google?.name) await TTS.setDefaultEngine(google.name);
        } catch {}
        try { await TTS.setDucking(true); } catch {}
        try { await TTS.setDefaultRate(ttsRateForPlatform(rate), true); } catch {}
      } catch {}
    };

    const onFinish = () => {
      if (!mounted) return;
      if (!livePlayingRef.current) return;
      const next = currentIndexRef.current + 1;
      const list = chunksRef.current;
      if (next < list.length) {
        currentIndexRef.current = next;
        setChunkIndex(next);
        AsyncStorage.setItem(AS_KEY_CHUNK_INDEX, String(next)).catch(()=>{});
        setTimeout(() => {
          TTS.speak(list[next], { androidParams: { KEY_PARAM_STREAM: 'STREAM_MUSIC' } });
        }, 60);
      } else {
        livePlayingRef.current = false;
        speakingRef.current = false;
        setStatus('stopped');
      }
    };

    const onCancel = () => {
      livePlayingRef.current = false;
      speakingRef.current = false;
      // status is set by controls
    };

    const onError = () => {
      // Try to continue; if at end, stop
      onFinish();
    };

    init();
    TTS.addEventListener('tts-finish', onFinish);
    TTS.addEventListener('tts-cancel', onCancel);
    TTS.addEventListener('tts-error', onError);

    return () => {
      mounted = false;
      TTS.removeEventListener('tts-finish', onFinish);
      TTS.removeEventListener('tts-cancel', onCancel);
      TTS.removeEventListener('tts-error', onError);
    };
  }, [rate]);

  // restore last session (stream-split; avoids loading huge files into RAM)
  useEffect(()=>{(async()=>{
    try{
      const [fp,idx,pos,r]=await Promise.all([
        AsyncStorage.getItem(AS_KEY_FILEPATH),
        AsyncStorage.getItem(AS_KEY_CHUNK_INDEX),
        AsyncStorage.getItem(AS_KEY_POSITION_SEC),
        AsyncStorage.getItem(AS_KEY_RATE),
      ]);
      if(r){ const rr=clamp(parseFloat(r),0.5,2.0); setRate(Number.isFinite(rr)?rr:DEFAULT_RATE); }
      if(!fp) return;
      const exists = await RNFS.exists(fp);
      if (!exists) return;
      const c = await splitLargeFileIntoChunks(fp, CHUNK_SIZE);
      if (!c.length) return;
      setFilePath(fp); setChunks(c);
      const startIdx = idx ? Math.max(0, Math.min(c.length-1, parseInt(idx,10)||0)) : 0;
      setChunkIndex(startIdx);
      setPosition(pos ? Math.max(0, parseFloat(pos)||0) : 0);
      setStatus('idle');
    }catch{}
  })();},[]);

  // persist progress
  useEffect(()=>{(async()=>{
    if(!filePath) return;
    await AsyncStorage.multiSet([
      [AS_KEY_FILEPATH,filePath],[AS_KEY_CHUNK_INDEX,String(chunkIndex)],
      [AS_KEY_RATE,String(rate)],[AS_KEY_POSITION_SEC,String(position)]
    ]);
  })();},[filePath,chunkIndex,rate,position]);

  // timers (FILE mode)
  function stopTimer(){ if(timerRef.current){clearInterval(timerRef.current); timerRef.current=null;} }
  function startTimer(){
    stopTimer();
    timerRef.current=setInterval(()=>{
      const s=soundRef.current; if(!s) return;
      s.getCurrentTime((sec)=>{ setPosition(sec|| 0); AsyncStorage.setItem(AS_KEY_POSITION_SEC, String(sec||0)).catch(()=>{}); });
    },250);
  }
  function releaseSound(){ try{soundRef.current?.release();}catch{} soundRef.current=null; }

  // ===== FILE mode playback =====
  const playChunkFile = useCallback(async (index:number, seekSec?:number)=>{
    if(!chunks.length || index<0 || index>=chunks.length) return;
    setStatus('loading');
    try{
      const wav = await synthesizeChunkToFile(chunks[index], rate);
      if(index+1<chunks.length) synthesizeChunkToFile(chunks[index+1], rate).catch(()=>{});
      releaseSound();
      await new Promise<void>((resolve)=>{
        const s=new Sound(wav,'',(e)=>{
          if(e){ setStatus('error'); Alert.alert('Load error', String(e)); resolve(); return; }
          soundRef.current=s;
          setDuration(s.getDuration()||0);
          try{ /* @ts-ignore */ s.setSpeed?.(clamp(rate,0.5,2.0)); }catch{}
          if(seekSec && seekSec>0){ s.setCurrentTime(Math.min(seekSec, s.getDuration()||seekSec)); setPosition(seekSec); }
          s.play((success)=>{
            stopTimer();
            if(!success){ setStatus('error'); return; }
            const next=index+1;
            if(next<chunks.length){
              setChunkIndex(next);
              AsyncStorage.setItem(AS_KEY_CHUNK_INDEX, String(next)).catch(()=>{});
              AsyncStorage.setItem(AS_KEY_POSITION_SEC, '0').catch(()=>{});
              setPosition(0);
              playChunk(next, 0);
            }else{ setStatus('stopped'); setPosition(0); }
          });
          startTimer(); setStatus('playing'); resolve();
        });
      });
    }catch(e:any){
      setStatus('error'); Alert.alert('Play error', String(e?.message||e));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[chunks,rate]);

  // ===== LIVE mode playback (continuous) =====
  const speakChunkLive = useCallback(async (index:number)=>{
    if(!chunks.length || index<0 || index>=chunks.length) return;
    await initTTS();
    try{ await TTS.setDefaultRate(ttsRateForPlatform(rate), true); }catch{}
    livePlayingRef.current = true;
    speakingRef.current = true;
    currentIndexRef.current = index;

    setStatus('playing'); setDuration(0); setPosition(0);
    setChunkIndex(index);
    AsyncStorage.setItem(AS_KEY_CHUNK_INDEX, String(index)).catch(()=>{});
    AsyncStorage.setItem(AS_KEY_POSITION_SEC, '0').catch(()=>{});

    // Kick off; global listeners will chain the rest
    TTS.speak(chunks[index], { androidParams: { KEY_PARAM_STREAM: 'STREAM_MUSIC' } });
  }, [chunks, rate]);

  // Dispatch to the right mode
  const playChunk = useCallback((index:number, seekSec?:number)=>{
    if (HAS_SYNTH_TO_FILE) return playChunkFile(index, seekSec);
    return speakChunkLive(index);
  },[playChunkFile,speakChunkLive]);

  // Controls
  const onPlay = useCallback(async ()=>{
    if(!chunks.length){ Alert.alert('No text','Pick a .txt file first.'); return; }
    await playChunk(chunkIndex, HAS_SYNTH_TO_FILE ? (position||0) : 0);
  },[chunks.length, chunkIndex, position, playChunk]);

  const onPause = useCallback(()=>{
    if(HAS_SYNTH_TO_FILE){ const s=soundRef.current; if(!s) return; s.pause(); stopTimer(); setStatus('paused'); }
    else { livePlayingRef.current = false; speakingRef.current = false; TTS.stop(); setStatus('paused'); }
  },[]);

  const onResume = useCallback(()=>{
    if(HAS_SYNTH_TO_FILE){
      const s=soundRef.current; if(!s) return;
      s.play((ok)=>{ stopTimer(); if(ok) setStatus('stopped'); else setStatus('error'); });
      startTimer(); setStatus('playing');
    }else{
      speakChunkLive(currentIndexRef.current); // restart from current index
    }
  },[speakChunkLive]);

  const onStop = useCallback(()=>{
    if(HAS_SYNTH_TO_FILE){ const s=soundRef.current; if(!s) return; s.stop(()=>{ setStatus('stopped'); setPosition(0); stopTimer(); }); }
    else { livePlayingRef.current = false; speakingRef.current = false; TTS.stop(); setStatus('stopped'); setPosition(0); }
  },[]);

  const onPrevChunk = useCallback(async ()=>{
    if(!chunks.length) return;
    const prev=Math.max(0,chunkIndex-1);
    setChunkIndex(prev);
    await AsyncStorage.setItem(AS_KEY_CHUNK_INDEX,String(prev));
    await AsyncStorage.setItem(AS_KEY_POSITION_SEC,'0'); setPosition(0);
    if (HAS_SYNTH_TO_FILE) await playChunk(prev,0);
    else speakChunkLive(prev);
  },[chunks.length,chunkIndex,playChunk,speakChunkLive]);

  const onNextChunk = useCallback(async ()=>{
    if(!chunks.length) return;
    const next=Math.min(chunks.length-1,chunkIndex+1);
    setChunkIndex(next);
    await AsyncStorage.setItem(AS_KEY_CHUNK_INDEX,String(next));
    await AsyncStorage.setItem(AS_KEY_POSITION_SEC,'0'); setPosition(0);
    if (HAS_SYNTH_TO_FILE) await playChunk(next,0);
    else speakChunkLive(next);
  },[chunks.length,chunkIndex,playChunk,speakChunkLive]);

  const seekBy = useCallback((delta:number)=>{
    if(!HAS_SYNTH_TO_FILE){ Alert.alert('Not seekable',"Seek requires cached-file mode."); return; }
    const s=soundRef.current; if(!s) return;
    const t=clamp((position||0)+delta, 0, duration||0);
    s.setCurrentTime(t); setPosition(t);
  },[position,duration]);

  const onChangeRate = useCallback(async (val:number)=>{
    const r=clamp(val,0.5,2.0); setRate(r);
    AsyncStorage.setItem(AS_KEY_RATE,String(r)).catch(()=>{});
    if(HAS_SYNTH_TO_FILE){ try{ /* @ts-ignore */ soundRef.current?.setSpeed?.(r); }catch{} }
    else { try{ await initTTS(); await TTS.setDefaultRate(ttsRateForPlatform(r), true);}catch{} }
  },[]);

  // ===== Pick & load text (streaming & UTF-8 safe) =====
  const pickAndLoadText = useCallback(async ()=>{
    try{
      const res = await DocumentPicker.pickSingle({
        type: [DocTypes.plainText, DocTypes.allFiles],
        copyTo: 'cachesDirectory',
        mode: 'open',
        presentationStyle: 'fullScreen',
      });

      const pickedUri = res.fileCopyUri || res.uri; // content:// or file://
      // (A) streaming native copy -> cache file we own
      const cachedPath = await copyPickedToCache(pickedUri, (res.name || 'text') + '.txt');

      // (B) stream & UTF-8–safe split into 1000-char chunks
      const c = await splitLargeFileIntoChunks(cachedPath, CHUNK_SIZE);
      if (!c.length) { Alert.alert('Empty file','The selected file has no text.'); return; }

      // (C) rename to a stable name we persist
      const dest = `${RNFS.CachesDirectoryPath}/${Date.now()}-${encodeURIComponent(res.name || 'text')}.txt`;
      try { await RNFS.moveFile(cachedPath, dest); } catch { await RNFS.copyFile(cachedPath, dest); }
      setFilePath(dest);
      setChunks(c); setChunkIndex(0); setPosition(0);
      await AsyncStorage.multiSet([[AS_KEY_FILEPATH,dest],[AS_KEY_CHUNK_INDEX,'0'],[AS_KEY_POSITION_SEC,'0']]);

      // (D) Pre-cache first/next chunk if available (FILE mode)
      if (HAS_SYNTH_TO_FILE) {
        await synthesizeChunkToFile(c[0], rate);
        if (c.length > 1) synthesizeChunkToFile(c[1], rate).catch(()=>{});
      }

      Alert.alert('Loaded', `Chunks: ${c.length}\nTap Play to start.`);
    }catch(e:any){
      if (DocumentPicker.isCancel(e)) return;
      Alert.alert('Picker error', String(e?.message||e));
    }
  }, [rate]);

  const prettyStatus = useMemo(()=> status[0].toUpperCase()+status.slice(1), [status]);

  return (
    <SafeAreaView style={styles.safe}>
      <View style={styles.container}>
        <Text style={styles.title}>
          Text → Speech ({HAS_SYNTH_TO_FILE ? 'FILE (cached, seekable)' : 'LIVE (no files)'})
        </Text>

        <View style={styles.card}>
          <Line label="Status" value={prettyStatus}/>
          <Line label="File" value={titleFromPath(filePath)}/>
          <Line label="Chunk" value={chunks.length?`${chunkIndex+1}/${chunks.length}`:'—'}/>
          <Line label="Pos" value={HAS_SYNTH_TO_FILE?`${position.toFixed(1)}s / ${duration.toFixed(1)}s`:'Not seekable in LIVE mode'}/>
          <Line label="Rate" value={`${rate.toFixed(2)}×`}/>
        </View>

        <View style={styles.row}>
          <Btn title="Pick .txt" onPress={pickAndLoadText}/>
        </View>

        <View style={styles.row}>
          {status==='playing'
            ? <Btn title="Pause" onPress={onPause}/>
            : <Btn title="Play / Resume" onPress={onPlay}/>}
          <Gap/><Btn title="Stop" onPress={onStop}/>
        </View>

        <View style={styles.row}>
          <Btn title="<< Prev" onPress={onPrevChunk}/><Gap/><Btn title="Next >>" onPress={onNextChunk}/>
        </View>

        <View style={styles.row}>
          <Btn title="<< -10s" onPress={()=>seekBy(-10)}/><Gap/><Btn title="+15s >>" onPress={()=>seekBy(15)}/>
        </View>

        <View style={[styles.card,{marginTop:16}]}>
          <Text style={styles.small}>Speed</Text>
          <Slider style={{width:'100%',height:40}} minimumValue={0.5} maximumValue={2.0} step={0.05}
                  value={rate} onSlidingComplete={onChangeRate}/>
          <Text style={styles.tip}>
            • Foreground-only (no services). Screen stays on via KeepAwake.{"\n"}
            • Streams large files safely (UTF-8 aware) and splits into 1000-char chunks.{"\n"}
            • Uses device TTS. If silent/missing, open system Text-to-speech settings.
          </Text>
          <Text style={styles.link} onPress={() => Linking.openSettings()}>Open system settings</Text>
        </View>
      </View>
    </SafeAreaView>
  );
}

// ===== UI bits =====
function Line({label,value}:{label:string; value:string}) {
  return <Text style={styles.label}>{label}: <Text style={styles.bold}>{value}</Text></Text>;
}
const Gap=()=> <View style={{width:12}}/>;
function Btn({title,onPress}:{title:string; onPress:()=>void}) {
  return (<TouchableOpacity onPress={onPress} style={styles.btn} activeOpacity={0.85}>
    <Text style={styles.btnText}>{title}</Text>
  </TouchableOpacity>);
}

const styles = StyleSheet.create({
  safe:{flex:1, backgroundColor:'#0b1220'},
  container:{flex:1, padding:16},
  title:{fontSize:20, color:'white', fontWeight:'700', marginBottom:12},
  card:{backgroundColor:'#121a2b', borderRadius:12, padding:14, borderWidth:1, borderColor:'#1d2945', marginBottom:12},
  label:{color:'#b7c1d9', marginBottom:6},
  bold:{color:'white', fontWeight:'700'},
  small:{color:'#9fb0d0', marginTop:4, marginBottom:8},
  tip:{color:'#9fb0d0', marginTop:8, lineHeight:20},
  link:{color:'#8bb3ff', marginTop:6, textDecorationLine:'underline'},
  row:{flexDirection:'row', alignItems:'center', marginTop:12},
  btn:{flex:1, backgroundColor:'#2f5aff', paddingVertical:12, borderRadius:10, alignItems:'center'},
  btnText:{color:'white', fontWeight:'700'},
});
