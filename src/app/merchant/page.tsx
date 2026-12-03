"use client";

import { useEffect, useRef, useState } from "react";
import { Phone, PhoneOff, Mic, MicOff, Radio, Store } from "lucide-react";

type Merchant = { merchant_name: string; phone: string; address: string };

export default function MerchantPage() {
  const [merchants, setMerchants] = useState<Merchant[]>([]);
  const [phone, setPhone] = useState("");
  const [status, setStatus] = useState("离线");
  const [error, setError] = useState("");
  const [callId, setCallId] = useState("");
  const [messages, setMessages] = useState<string[]>([]);
  const [microphoneEnabled, setMicrophoneEnabled] = useState(true);
  const microphoneEnabledRef = useRef(true);
  const control = useRef<WebSocket | null>(null);
  const media = useRef<WebSocket | null>(null);
  const audio = useRef<AudioContext | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const sources = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextTime = useRef(0);
  const inFlight = useRef(false);
  const pcm = useRef<number[]>([]);
  const chunkMs = useRef(200);
  const finalReply = useRef(false);
  const activeId = useRef("");

  function stopAudio() {
    stream.current?.getTracks().forEach(track => track.stop());
    stream.current = null;
    media.current?.close();
    media.current = null;
    sources.current.forEach(source => { try { source.stop(); } catch {} });
    sources.current.clear();
    void audio.current?.close();
    audio.current = null;
    pcm.current = [];
    inFlight.current = false;
    finalReply.current = false;
    nextTime.current = 0;
  }

  useEffect(() => {
    fetch("/api/merchant/directory").then(async response => {
      const value = await response.json();
      if (!response.ok) throw new Error(value.error);
      setMerchants(value.merchants);
      setPhone(value.merchants[0]?.phone ?? "");
    }).catch(reason => setError(String(reason)));
    return () => { control.current?.close(); stopAudio(); };
  }, []);

  const wsUrl = (path: string) => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`;

  function goOnline() {
    setError("");
    setStatus("连接中");
    const socket = new WebSocket(wsUrl("/merchant-control"));
    control.current = socket;
    socket.onopen = () => socket.send(JSON.stringify({ type: "merchant.register", phone }));
    socket.onmessage = event => {
      const value = JSON.parse(event.data);
      if (value.type === "merchant.online") setStatus("在线");
      if (value.type === "merchant.ringing") {
        activeId.current = value.call_id;
        setCallId(value.call_id);
        setMessages([]);
        setStatus("来电");
      }
      if (value.type === "merchant.connected") {
        setStatus("通话中");
        void connectMedia(value.media_token).catch(reason => {
          setError(String(reason));
          socket.send(JSON.stringify({ type: "merchant.hangup", call_id: activeId.current }));
          stopAudio();
        });
      }
      if (value.type === "merchant.ended") {
        stopAudio();
        setCallId("");
        setStatus("在线");
        setMessages(previous => [...previous, `通话结束：${value.result.merchant_feedback}`]);
      }
      if (value.type === "merchant.error") setError(value.message);
    };
    socket.onerror = () => setError("商家连接失败");
    socket.onclose = () => { stopAudio(); control.current = null; setStatus("离线"); setCallId(""); };
  }

  async function answer() {
    setError("");
    try {
      const context = new AudioContext();
      audio.current = context;
      await context.resume();
      stream.current = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      stream.current.getAudioTracks().forEach(track => { track.enabled = microphoneEnabledRef.current; });
      control.current?.send(JSON.stringify({ type: "merchant.accept", call_id: callId }));
      setStatus("接通中");
    } catch (reason) {
      stopAudio();
      setError(String(reason));
    }
  }

  async function connectMedia(mediaToken: string) {
    const context = audio.current!;
    const defaults = await fetch("/defaults").then(response => response.json());
    chunkMs.current = defaults.config.audio_chunk_ms ?? 200;
    await context.audioWorklet.addModule("/duplex_pcm_capture.js");
    const socket = new WebSocket(wsUrl(`/merchant-ws?merchant_token=${encodeURIComponent(mediaToken)}`));
    media.current = socket;
    const send = (value: object) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
    };
    const drain = () => {
      const samples = Math.round(context.sampleRate * chunkMs.current / 1000);
      if (inFlight.current || pcm.current.length < samples || socket.readyState !== WebSocket.OPEN) return;
      const bytes = new Uint8Array(new Int16Array(pcm.current.splice(0, samples)).buffer);
      let binary = "";
      bytes.forEach(byte => { binary += String.fromCharCode(byte); });
      inFlight.current = true;
      send({ type: "audio", audio: btoa(binary), format: "pcm16", sample_rate_hz: context.sampleRate });
    };
    socket.onopen = () => {
      send({ type: "configure", tts_enabled: true });
      const input = context.createMediaStreamSource(stream.current!);
      const worklet = new AudioWorkletNode(context, "duplex-pcm-capture");
      const silent = context.createGain();
      silent.gain.value = 0;
      input.connect(worklet).connect(silent).connect(context.destination);
      worklet.port.onmessage = event => {
        const samples = new Int16Array(event.data);
        if (!microphoneEnabledRef.current) samples.fill(0);
        samples.forEach(sample => pcm.current.push(sample));
        if (pcm.current.length > context.sampleRate * 10) {
          setError("音频发送积压，通话已停止");
          control.current?.send(JSON.stringify({ type: "merchant.hangup", call_id: activeId.current }));
          stopAudio();
          return;
        }
        drain();
      };
    };
    socket.onmessage = event => {
      const value = JSON.parse(event.data);
      if (value.type === "transition") { inFlight.current = false; drain(); }
      if (value.type === "chat.done" && value.text !== "listening") {
        setMessages(previous => [...previous, value.text]);
      }
      if (value.type === "tts.audio") {
        const bytes = Uint8Array.from(atob(value.pcm), char => char.charCodeAt(0));
        const samples = new Int16Array(bytes.buffer);
        const buffer = context.createBuffer(1, samples.length, value.sample_rate_hz ?? 24000);
        const channel = buffer.getChannelData(0);
        samples.forEach((sample, index) => { channel[index] = sample / 32768; });
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        sources.current.add(source);
        send({ type: "playback.state", active: true });
        const start = Math.max(context.currentTime + 0.02, nextTime.current);
        nextTime.current = start + buffer.duration;
        source.onended = () => {
          sources.current.delete(source);
          if (!sources.current.size) {
            send({ type: "playback.state", active: false });
            if (finalReply.current) send({ type: "merchant.playback.complete" });
          }
        };
        source.start(start);
      }
      if (value.type === "chat.cancelled" || value.type === "tts.cancelled") {
        sources.current.forEach(source => { try { source.stop(); } catch {} });
        sources.current.clear();
        nextTime.current = context.currentTime;
        send({ type: "playback.state", active: false });
      }
      if (value.type === "merchant.finish") {
        finalReply.current = true;
        if (!sources.current.size) send({ type: "merchant.playback.complete" });
      }
      if (["error", "chat.error", "tts.error"].includes(value.type)) setError(value.message);
    };
    socket.onerror = () => setError("通话音频连接失败");
    socket.onclose = () => {
      if (media.current === socket) {
        control.current?.send(JSON.stringify({ type: "merchant.hangup", call_id: activeId.current }));
        stopAudio();
      }
    };
  }

  function hangup() {
    control.current?.send(JSON.stringify({
      type: status === "来电" ? "merchant.reject" : "merchant.hangup", call_id: callId,
    }));
    stopAudio();
  }

  function toggleMicrophone() {
    const enabled = !microphoneEnabledRef.current;
    microphoneEnabledRef.current = enabled;
    setMicrophoneEnabled(enabled);
    stream.current?.getAudioTracks().forEach(track => { track.enabled = enabled; });
    pcm.current = [];
  }

  return (
    <main className="min-h-screen bg-zinc-50 text-zinc-900">
      <header className="border-b bg-white px-6 py-4 flex items-center justify-between">
        <h1 className="text-xl font-semibold flex items-center gap-2"><Store size={22} />商家电话端</h1>
        <span className="flex items-center gap-2 text-sm"><Radio size={16} className={status === "离线" ? "text-zinc-400" : "text-emerald-600"} />{status}</span>
      </header>
      <div className="max-w-3xl mx-auto px-5 py-8 space-y-6">
        <section className="max-w-lg">
          <label className="text-sm">门店<select className="mt-2 w-full border rounded p-3 bg-white" value={phone} disabled={status !== "离线"} onChange={event => setPhone(event.target.value)}>
            {merchants.map(item => <option key={item.phone} value={item.phone}>{item.merchant_name} · {item.address}</option>)}
          </select></label>
        </section>
        <section className="border-y py-5 flex flex-wrap gap-3 items-center">
          {status === "离线" ? <button className="flex gap-2 items-center bg-emerald-700 text-white px-4 py-2 rounded disabled:opacity-40" disabled={!phone} onClick={goOnline}><Radio size={18} />上线</button>
            : <button className="flex gap-2 items-center border px-4 py-2 rounded" onClick={() => control.current?.close()}><Radio size={18} />下线</button>}
          {status === "来电" && <button className="flex gap-2 items-center bg-emerald-700 text-white px-4 py-2 rounded" onClick={answer}><Phone size={18} />接听</button>}
          {callId && <button className="flex gap-2 items-center bg-red-700 text-white px-4 py-2 rounded" onClick={hangup}><PhoneOff size={18} />{status === "来电" ? "拒接" : "挂断"}</button>}
          <button type="button" aria-pressed={!microphoneEnabled}
            title={microphoneEnabled ? "屏蔽麦克风输入" : "恢复麦克风输入"}
            className={"flex gap-2 items-center border px-4 py-2 rounded "
              + (microphoneEnabled ? "bg-white" : "border-red-700 text-red-700 bg-red-50")}
            onClick={toggleMicrophone}>
            {microphoneEnabled ? <Mic size={18} /> : <MicOff size={18} />}
            {microphoneEnabled ? "屏蔽麦克风" : "恢复麦克风"}
          </button>
        </section>
        {error && <p role="alert" className="text-red-700 text-sm break-words">{error}</p>}
        <section><h2 className="text-sm font-medium text-zinc-500 mb-4">通话记录</h2>
          {messages.length ? messages.map((text, index) => <p key={index} className="py-3 border-b text-base leading-7 break-words">{text}</p>)
            : <p className="text-zinc-400 text-sm">暂无通话</p>}
        </section>
      </div>
    </main>
  );
}
