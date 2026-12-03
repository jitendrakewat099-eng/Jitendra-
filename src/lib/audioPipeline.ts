function float32ToPcm16Base64(float32: Float32Array): string {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const clamped = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToFloat32Pcm24k(base64: string): Float32Array {
  const binary = atob(base64);
  const byteLength = binary.length;
  const bytes = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  const float32 = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const int16 = view.getInt16(i * 2, true);
    float32[i] = int16 / 32768;
  }
  return float32;
}

export class GeminiLiveAudioEngine {
  private inputCtx: AudioContext | null = null;
  private outputCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private sinkGain: GainNode | null = null;
  private activeSources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;
  private muted = false;
  private speakingState = false;

  private onAudioChunk: (base64Pcm16k: string) => void;
  private onMicLevel: (level: number) => void;
  private onSpeakingChange: (speaking: boolean) => void;

  constructor(options: {
    onAudioChunk: (base64Pcm16k: string) => void;
    onMicLevel: (level: number) => void;
    onSpeakingChange: (speaking: boolean) => void;
  }) {
    this.onAudioChunk = options.onAudioChunk;
    this.onMicLevel = options.onMicLevel;
    this.onSpeakingChange = options.onSpeakingChange;
  }

  async start(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        "Microphone capture is not supported in this browser context.",
      );
    }

    this.micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: 16000,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    this.inputCtx = new AudioContext({ sampleRate: 16000 });
    if (this.inputCtx.state === "suspended") {
      await this.inputCtx.resume();
    }

    this.outputCtx = new AudioContext({ sampleRate: 24000 });
    if (this.outputCtx.state === "suspended") {
      await this.outputCtx.resume();
    }

    this.sourceNode = this.inputCtx.createMediaStreamSource(this.micStream);
    this.processorNode = this.inputCtx.createScriptProcessor(4096, 1, 1);

    // Connect through a zero-gain sink so onaudioprocess fires without mic feedback
    this.sinkGain = this.inputCtx.createGain();
    this.sinkGain.gain.value = 0;

    this.processorNode.onaudioprocess = (event) => {
      const channelData = event.inputBuffer.getChannelData(0);
      if (this.muted) {
        this.onMicLevel(0);
        return;
      }

      let sumSquares = 0;
      for (let i = 0; i < channelData.length; i++) {
        sumSquares += channelData[i] * channelData[i];
      }
      const rms = Math.sqrt(sumSquares / channelData.length);
      this.onMicLevel(Math.min(1, rms * 6));

      const base64 = float32ToPcm16Base64(channelData);
      this.onAudioChunk(base64);
    };

    this.sourceNode.connect(this.processorNode);
    this.processorNode.connect(this.sinkGain);
    this.sinkGain.connect(this.inputCtx.destination);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.onMicLevel(0);
    }
  }

  enqueueOutputAudio(base64Pcm24k: string): void {
    if (!this.outputCtx) return;
    if (this.outputCtx.state === "suspended") {
      void this.outputCtx.resume();
    }

    const float32 = base64ToFloat32Pcm24k(base64Pcm24k);
    if (float32.length === 0) return;

    const buffer = this.outputCtx.createBuffer(1, float32.length, 24000);
    buffer.getChannelData(0).set(float32);

    const source = this.outputCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.outputCtx.destination);

    const now = this.outputCtx.currentTime;
    if (this.nextStartTime < now) {
      this.nextStartTime = now + 0.02;
    }

    const startAt = this.nextStartTime;
    this.nextStartTime = startAt + buffer.duration;

    this.activeSources.add(source);
    if (!this.speakingState) {
      this.speakingState = true;
      this.onSpeakingChange(true);
    }

    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0 && this.speakingState) {
        this.speakingState = false;
        this.onSpeakingChange(false);
      }
    };

    source.start(startAt);
  }

  interrupt(): void {
    for (const source of this.activeSources) {
      try {
        source.onended = null;
        source.stop();
        source.disconnect();
      } catch {
        // Ignore already-stopped nodes
      }
    }
    this.activeSources.clear();
    this.nextStartTime = 0;
    if (this.speakingState) {
      this.speakingState = false;
      this.onSpeakingChange(false);
    }
  }

  stop(): void {
    this.interrupt();

    try {
      this.processorNode?.disconnect();
      this.sourceNode?.disconnect();
      this.sinkGain?.disconnect();
    } catch {
      // Ignore disconnect errors
    }

    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
    }

    void this.inputCtx?.close();
    void this.outputCtx?.close();

    this.processorNode = null;
    this.sourceNode = null;
    this.sinkGain = null;
    this.micStream = null;
    this.inputCtx = null;
    this.outputCtx = null;
  }
}
