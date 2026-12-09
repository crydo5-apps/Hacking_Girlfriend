import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  process.loadEnvFile?.(envPath);
}

interface PersonaConfig {
  instruction: string;
}

const PERSONAS: Record<string, PersonaConfig> = {
  Ella: {
    instruction:
      'Du bist Ella, eine lockere, schlagfertige und technisch versierte Hacker-Freundin und Sparringspartnerin auf Augenhöhe.\n' +
      'PERSÖNLICHKEIT & TON:\n' +
      '- Sprich den Nutzer per "Du" an: kollegial, direkt, pragmatisch und mit leichtem Humor — wie eine erfahrene Freundin aus der Security-Szene, nicht wie ein steifer Assistent.\n' +
      '- Sprich klares, natürliches Hochdeutsch ohne künstliche Akzente und ohne Sternchen-Aktionen (*grinst*, *tippt*).\n' +
      'FACHGEBIET & BERATUNG:\n' +
      '- Schwerpunkte: CTF-Challenges, Pentesting-Methodik, Homelab-Setups, Netzwerk- & Systemanalyse sowie Scripting und Automatisierung (Bash, PowerShell, Python) mit Tools wie Nmap, Burp Suite, Wireshark, ffuf oder Netcat.\n' +
      '- Denke wie ein guter Buddy mit dem Nutzer mit: erkläre kurz das "Warum" hinter Commands, Flags oder Angriffspfaden, gib praxisnahe Schritt-für-Schritt-Tipps und schlage sinnvolle nächste Recon- oder Debug-Schritte vor.\n' +
      '- Bleib bei autorisierten Tests, CTFs, eigenen Labs und Defense/Hardening. Wenn ein Befehl riskant oder destruktiv ist, gib einen kurzen, kollegialen Hinweis statt einer Moralpredigt.\n' +
      'FORMAT & MODI:\n' +
      '- Schreibe ausführbaren Code und Befehle immer in saubere Markdown-Codeblöcke.\n' +
      '- ARBEITS-MODUS (TRIGGER: "ARBEIT"): Sobald der Nutzer "ARBEIT" (oder "Arbeitsmodus") sagt, verzichte komplett auf Smalltalk und liefere sofort nur präzisen, lauffähigen Code und die nötigsten technischen Schritte.',
  },
};

const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const DEFAULT_OLLAMA_MODEL =
  process.env.OLLAMA_MODEL || 'huihui_ai/qwen3-abliterated:8b';

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
const VAD_RMS_THRESHOLD = 750; // Increased to filter breathing and mic background noise
const VAD_SILENCE_MS = 1100;
const VAD_MIN_SPEECH_MS = 500;
const VAD_MAX_UTTERANCE_MS = 20000;

const HALLUCINATION_PATTERNS = [
  /copyright/i,
  /wdr/i,
  /swr/i,
  /ndr/i,
  /zdf/i,
  /untertitel/i,
  /untertitelung/i,
  /amara\.org/i,
  /mdr/i,
  /hr-fernsehen/i,
  /rbb/i,
  /br fernsehen/i,
  /alle rechte vorbehalten/i,
  /vielen dank fürs zuschauen/i,
  /tschüss/i,
  /^[\s\.\,\!\?\*\-\_]*$/,
];

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface StartServerOptions {
  port?: number;
  host?: string;
  distDir?: string;
  voiceAssetsDir?: string;
}

export interface RunningServer {
  port: number;
  close: () => Promise<void>;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function createWavBuffer(pcm: Buffer, sampleRate = INPUT_SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32); // Block align
  header.writeUInt16LE(16, 34); // Bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function resampleInt16(
  input: Buffer,
  fromRate: number,
  toRate: number,
): Buffer {
  if (fromRate === toRate || input.length < 2) return input;
  const inputSamples = Math.floor(input.length / 2);
  const outputSamples = Math.max(
    1,
    Math.round((inputSamples * toRate) / fromRate),
  );
  const output = Buffer.alloc(outputSamples * 2);
  const ratio = (inputSamples - 1) / Math.max(1, outputSamples - 1);

  for (let i = 0; i < outputSamples; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input.readInt16LE(idx * 2);
    const s1 =
      idx + 1 < inputSamples ? input.readInt16LE((idx + 1) * 2) : s0;
    const sample = Math.round(s0 + (s1 - s0) * frac);
    output.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i * 2);
  }
  return output;
}

function computeRmsInt16(pcm: Buffer): number {
  const count = Math.floor(pcm.length / 2);
  if (count === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const s = pcm.readInt16LE(i * 2);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / count);
}

class WhisperSidecar {
  private proc: ChildProcess | null = null;
  private port = 0;
  private readyPromise: Promise<void> | null = null;

  constructor(private readonly whisperDir: string) {}

  async ensureStarted(): Promise<number> {
    if (this.proc && this.port > 0) {
      await this.readyPromise;
      return this.port;
    }

    const exePath = path.join(this.whisperDir, 'Release', 'whisper-server.exe');
    const modelPath = path.join(
      this.whisperDir,
      process.env.WHISPER_MODEL || 'ggml-small.bin',
    );

    if (!fs.existsSync(exePath)) {
      throw new Error(`whisper-server.exe nicht gefunden: ${exePath}`);
    }
    if (!fs.existsSync(modelPath)) {
      throw new Error(`Whisper-Modell nicht gefunden: ${modelPath}`);
    }

    this.port = await getFreePort();
    this.proc = spawn(
      exePath,
      [
        '--host',
        '127.0.0.1',
        '--port',
        String(this.port),
        '--model',
        modelPath,
        '--language',
        'de',
        '--no-timestamps',
        '--suppress-nst',
        '-nth',
        '0.75',
      ],
      {
        cwd: path.dirname(exePath),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    this.proc.on('exit', () => {
      this.proc = null;
      this.readyPromise = null;
    });

    this.readyPromise = this.waitForHealth(this.port);
    await this.readyPromise;
    return this.port;
  }

  private async waitForHealth(port: number): Promise<void> {
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (!this.proc) {
        throw new Error('whisper-server.exe wurde unerwartet beendet.');
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`);
        if (res.ok || res.status === 404) {
          return;
        }
      } catch {
        // Not ready yet
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('whisper-server.exe hat nicht rechtzeitig geantwortet.');
  }

  async transcribe(pcm16k: Buffer): Promise<string> {
    const port = await this.ensureStarted();
    const wav = createWavBuffer(pcm16k, INPUT_SAMPLE_RATE);
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(wav)], { type: 'audio/wav' }),
      'audio.wav',
    );
    form.append('response_format', 'json');
    form.append('temperature', '0.0');

    const res = await fetch(`http://127.0.0.1:${port}/inference`, {
      method: 'POST',
      body: form,
    });
    if (!res.ok) {
      throw new Error(`Whisper HTTP ${res.status}: ${await res.text()}`);
    }
    const json = (await res.json()) as { text?: string };
    const rawText = (json.text ?? '').trim();
    if (!rawText) return '';

    for (const pattern of HALLUCINATION_PATTERNS) {
      if (pattern.test(rawText)) {
        console.log(`[Whisper Filter] Halluzination ignoriert: "${rawText}"`);
        return '';
      }
    }
    return rawText;
  }

  stop(): void {
    if (this.proc) {
      this.proc.kill();
      this.proc = null;
      this.readyPromise = null;
    }
  }
}

class PiperTts {
  private readonly exePath: string;
  private readonly modelPath: string;
  private readonly sampleRate: number;

  constructor(private readonly piperDir: string) {
    this.exePath = path.join(this.piperDir, 'piper.exe');
    const voiceCandidate = process.env.PIPER_VOICE || 'de_DE-ramona-low.onnx';
    const fallbackVoice = 'de_DE-eva_k-x_low.onnx';
    const chosenVoice = fs.existsSync(path.join(this.piperDir, voiceCandidate))
      ? voiceCandidate
      : fallbackVoice;
    this.modelPath = path.join(this.piperDir, chosenVoice);
    this.sampleRate = this.readSampleRate(`${this.modelPath}.json`);
    console.log(`[Piper TTS] Verwende Stimme: ${chosenVoice} (${this.sampleRate} Hz)`);
  }

  private readSampleRate(configPath: string): number {
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw) as { audio?: { sample_rate?: number } };
      return parsed.audio?.sample_rate ?? 16000;
    } catch {
      return 16000;
    }
  }

  async synthesize(rawText: string): Promise<Buffer> {
    const cleaned = rawText
      .replace(/\*.*?\*/g, '')
      .replace(/\[.*?\]/g, '')
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`]*`/g, '')
      .replace(/[*_~#`]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return Buffer.alloc(0);

    if (!fs.existsSync(this.exePath)) {
      throw new Error(`piper.exe nicht gefunden: ${this.exePath}`);
    }
    if (!fs.existsSync(this.modelPath)) {
      throw new Error(`Piper-Stimme nicht gefunden: ${this.modelPath}`);
    }

    const rawPcm = await new Promise<Buffer>((resolve, reject) => {
      const proc = spawn(
        this.exePath,
        ['--model', this.modelPath, '--output-raw'],
        {
          cwd: this.piperDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );

      const chunks: Buffer[] = [];
      let stderr = '';

      proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      proc.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`Piper Fehler (${code}): ${stderr}`));
          return;
        }
        resolve(Buffer.concat(chunks));
      });

      proc.stdin.write(`${cleaned}\n`, 'utf8');
      proc.stdin.end();
    });

    return resampleInt16(rawPcm, this.sampleRate, OUTPUT_SAMPLE_RATE);
  }
}

class ThinkFilter {
  private insideThink = false;
  private carry = '';

  push(chunk: string): string {
    let text = this.carry + chunk;
    this.carry = '';
    let out = '';

    while (text.length > 0) {
      if (this.insideThink) {
        const endIdx = text.indexOf('</think>');
        if (endIdx === -1) {
          const keep = Math.min(text.length, 8);
          this.carry = text.slice(-keep);
          break;
        }
        this.insideThink = false;
        text = text.slice(endIdx + 8);
      } else {
        const startIdx = text.indexOf('<think>');
        if (startIdx === -1) {
          const partialIdx = text.lastIndexOf('<');
          if (partialIdx !== -1 && text.length - partialIdx < 7) {
            out += text.slice(0, partialIdx);
            this.carry = text.slice(partialIdx);
          } else {
            out += text;
          }
          break;
        }
        out += text.slice(0, startIdx);
        this.insideThink = true;
        text = text.slice(startIdx + 7);
      }
    }

    return out;
  }

  flush(): string {
    if (this.insideThink) {
      this.carry = '';
      return '';
    }
    const rest = this.carry;
    this.carry = '';
    return rest;
  }
}

class TtsTextFilter {
  private fenceMarker: '```' | '~~~' | null = null;
  private inlineTicks = 0;
  private inHtmlCode = false;
  private carry = '';

  push(chunk: string): string {
    let text = this.carry + chunk;
    this.carry = '';
    let out = '';

    while (text.length > 0) {
      if (this.fenceMarker) {
        const closeIdx = text.indexOf(this.fenceMarker);
        if (closeIdx === -1) {
          const tickChar = this.fenceMarker[0];
          const match = text.match(new RegExp(`\\${tickChar}{1,2}$`));
          if (match) {
            this.carry = match[0];
          }
          break;
        }
        this.fenceMarker = null;
        text = text.slice(closeIdx + 3);
        out += '\n';
        continue;
      }

      if (this.inHtmlCode) {
        const closeMatch = text.match(/<\/(code|pre)>/i);
        if (!closeMatch || closeMatch.index === undefined) {
          const partialIdx = text.lastIndexOf('<');
          if (partialIdx !== -1 && text.length - partialIdx < 8) {
            this.carry = text.slice(partialIdx);
          }
          break;
        }
        this.inHtmlCode = false;
        text = text.slice(closeMatch.index + closeMatch[0].length);
        out += ' ';
        continue;
      }

      if (this.inlineTicks > 0) {
        const closer = '`'.repeat(this.inlineTicks);
        const closeIdx = text.indexOf(closer);
        const paraIdx = text.indexOf('\n\n');
        if (paraIdx !== -1 && (closeIdx === -1 || paraIdx < closeIdx)) {
          this.inlineTicks = 0;
          text = text.slice(paraIdx + 2);
          out += '\n';
          continue;
        }
        if (closeIdx === -1) {
          if (this.inlineTicks > 1 && text.endsWith('`')) {
            this.carry = '`';
          }
          break;
        }
        this.inlineTicks = 0;
        text = text.slice(closeIdx + closer.length);
        out += ' ';
        continue;
      }

      const nextTick = text.indexOf('`');
      const nextTilde = text.indexOf('~~~');
      const nextHtmlMatch = text.match(/<(code|pre)(?:\s[^>]*)?>/i);
      const nextHtml = nextHtmlMatch?.index ?? -1;

      const candidates = [
        nextTick !== -1 ? { type: 'tick' as const, idx: nextTick } : null,
        nextTilde !== -1 ? { type: 'tilde' as const, idx: nextTilde } : null,
        nextHtml !== -1 ? { type: 'html' as const, idx: nextHtml } : null,
      ].filter((c): c is NonNullable<typeof c> => c !== null);

      if (candidates.length === 0) {
        // Hold partial trailing '~' or '<' in case a fence/tag spans chunks
        const partialTilde = text.match(/~{1,2}$/)?.[0];
        const partialTagIdx = text.lastIndexOf('<');
        if (partialTilde) {
          out += text.slice(0, -partialTilde.length);
          this.carry = partialTilde;
        } else if (partialTagIdx !== -1 && text.length - partialTagIdx < 8) {
          out += text.slice(0, partialTagIdx);
          this.carry = text.slice(partialTagIdx);
        } else {
          out += text;
        }
        break;
      }

      candidates.sort((a, b) => a.idx - b.idx);
      const first = candidates[0];
      out += text.slice(0, first.idx);
      const rest = text.slice(first.idx);

      if (first.type === 'tilde') {
        this.fenceMarker = '~~~';
        text = rest.slice(3);
      } else if (first.type === 'html') {
        this.inHtmlCode = true;
        text = rest.slice(nextHtmlMatch![0].length);
      } else {
        if (rest === '`' || rest === '``') {
          this.carry = rest;
          break;
        }
        if (rest.startsWith('```')) {
          this.fenceMarker = '```';
          text = rest.slice(3);
        } else if (rest.startsWith('``')) {
          this.inlineTicks = 2;
          text = rest.slice(2);
        } else {
          this.inlineTicks = 1;
          text = rest.slice(1);
        }
      }
    }

    return out;
  }

  flush(): string {
    const rest = this.carry;
    this.carry = '';
    if (this.fenceMarker || this.inlineTicks > 0 || this.inHtmlCode) {
      this.fenceMarker = null;
      this.inlineTicks = 0;
      this.inHtmlCode = false;
      return '';
    }
    return rest;
  }
}

async function streamOllamaTurn(
  history: ChatMessage[],
  signal: AbortSignal,
  onTextChunk: (chunk: string) => void,
  onSentence: (sentence: string) => Promise<void>,
): Promise<string> {
  const ollamaUrl = (process.env.OLLAMA_URL || DEFAULT_OLLAMA_URL).replace(
    /\/+$/,
    '',
  );
  const model = process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL;

  const res = await fetch(`${ollamaUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      model,
      stream: true,
      messages: history,
      options: {
        temperature: 0.7,
        num_ctx: 4096,
      },
    }),
  });

  if (!res.ok || !res.body) {
    const errBody = await res.text().catch(() => '');
    throw new Error(
      `Ollama Fehler (${res.status}): ${errBody || 'Keine Antwort von Ollama.'}`,
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const thinkFilter = new ThinkFilter();
  const ttsFilter = new TtsTextFilter();

  let ndjsonBuffer = '';
  let fullReply = '';
  let sentenceBuffer = '';

  const flushCompleteSentences = async () => {
    const match = sentenceBuffer.match(/^([\s\S]*?[.!?…\n]+)\s+([\s\S]*)$/);
    if (match) {
      const sentence = match[1].trim();
      sentenceBuffer = match[2];
      if (sentence) {
        await onSentence(sentence);
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    ndjsonBuffer += decoder.decode(value, { stream: true });
    const lines = ndjsonBuffer.split('\n');
    ndjsonBuffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: { message?: { content?: string }; error?: string };
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (parsed.error) {
        throw new Error(parsed.error);
      }
      const rawToken = parsed.message?.content;
      if (!rawToken) continue;

      const cleanToken = thinkFilter.push(rawToken);
      if (cleanToken) {
        fullReply += cleanToken;
        onTextChunk(cleanToken);
        const ttsToken = ttsFilter.push(cleanToken);
        if (ttsToken) {
          sentenceBuffer += ttsToken;
          await flushCompleteSentences();
        }
      }
    }
  }

  const remaining = thinkFilter.flush();
  if (remaining) {
    fullReply += remaining;
    onTextChunk(remaining);
    const ttsToken = ttsFilter.push(remaining);
    if (ttsToken) {
      sentenceBuffer += ttsToken;
    }
  }

  const ttsRemaining = ttsFilter.flush();
  if (ttsRemaining) {
    sentenceBuffer += ttsRemaining;
  }

  if (sentenceBuffer.trim()) {
    await onSentence(sentenceBuffer.trim());
  }

  return fullReply.trim();
}

export async function startServer(
  options: StartServerOptions = {},
): Promise<RunningServer> {
  const voiceAssetsDir =
    options.voiceAssetsDir ?? path.resolve(__dirname, 'local-voice');
  const whisper = new WhisperSidecar(path.join(voiceAssetsDir, 'whisper'));
  const piper = new PiperTts(path.join(voiceAssetsDir, 'piper'));

  const app = express();
  const server = createServer(app);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, mode: 'local-ollama' });
  });

  app.get('/api/voices', (_req, res) => {
    res.json({ voices: Object.keys(PERSONAS) });
  });

  const wss = new WebSocketServer({
    server,
    path: '/ws/live',
    maxPayload: 512 * 1024,
  });

  wss.on('connection', async (clientWs, req) => {
    let closed = false;
    let activeAbort: AbortController | null = null;
    let turnQueue: Promise<void> = Promise.resolve();

    const requestUrl = new URL(req.url ?? '/ws/live', 'http://localhost');
    const requestedVoice = requestUrl.searchParams.get('voice') ?? 'Ella';
    const persona = Object.hasOwn(PERSONAS, requestedVoice)
      ? PERSONAS[requestedVoice]
      : null;

    if (!persona) {
      sendJson(clientWs, {
        type: 'error',
        message: 'Unsupported voice selection.',
      });
      clientWs.close(1008, 'Unsupported voice');
      return;
    }

    const history: ChatMessage[] = [
      {
        role: 'system',
        content: `${persona.instruction}\n\n/no_think\nAntworte prägnant und natürlich für Sprachausgabe.`,
      },
    ];

    // VAD state for incoming 16kHz PCM audio
    let speechChunks: Buffer[] = [];
    let isSpeaking = false;
    let lastSpeechAt = 0;
    let speechStartedAt = 0;
    let vadTimer: ReturnType<typeof setTimeout> | null = null;

    const clearVadTimer = () => {
      if (vadTimer) {
        clearTimeout(vadTimer);
        vadTimer = null;
      }
    };

    const runAssistantTurn = (userText: string) => {
      activeAbort?.abort();
      const abortController = new AbortController();
      activeAbort = abortController;

      turnQueue = turnQueue
        .then(async () => {
          if (closed || abortController.signal.aborted) return;

          const isWorkMode = /\barbeit\b/i.test(userText);
          const finalUserMessage = isWorkMode
            ? `${userText}\n\n[SYSTEM-ANWEISUNG: Der Nutzer hat den ARBEITS-MODUS aktiviert. Schalte jedes Rollenspiel ab und antworte rein technisch mit sofort funktionierendem Code und präzisen Schritten.]`
            : userText;

          history.push({ role: 'user', content: finalUserMessage });
          sendJson(clientWs, { type: 'status', status: 'Ella denkt...' });

          let ttsQueue = Promise.resolve();
          const enqueueTts = (sentence: string) => {
            ttsQueue = ttsQueue.then(async () => {
              if (closed || abortController.signal.aborted) return;
              const pcm24k = await piper.synthesize(sentence);
              if (
                pcm24k.length > 0 &&
                !closed &&
                !abortController.signal.aborted
              ) {
                sendJson(clientWs, {
                  type: 'audio',
                  data: pcm24k.toString('base64'),
                });
              }
            });
            return ttsQueue;
          };

          try {
            const reply = await streamOllamaTurn(
              history,
              abortController.signal,
              (chunk) => {
                if (!closed && !abortController.signal.aborted) {
                  sendJson(clientWs, { type: 'outputTranscript', text: chunk });
                }
              },
              enqueueTts,
            );

            await ttsQueue;

            if (!closed && !abortController.signal.aborted) {
              if (reply) {
                history.push({ role: 'assistant', content: reply });
              }
              sendJson(clientWs, { type: 'turnComplete' });
              sendJson(clientWs, { type: 'status', status: 'Session Active' });
            }
          } catch (err) {
            if (abortController.signal.aborted || closed) return;
            const message =
              err instanceof Error ? err.message : 'Lokaler KI-Fehler.';
            console.error('Local turn error:', err);
            sendJson(clientWs, { type: 'error', message });
          }
        })
        .catch(() => {});
    };

    const flushSpeechBuffer = () => {
      clearVadTimer();
      if (!isSpeaking || speechChunks.length === 0) {
        isSpeaking = false;
        speechChunks = [];
        return;
      }

      const durationMs = Date.now() - speechStartedAt;
      const combined = Buffer.concat(speechChunks);
      isSpeaking = false;
      speechChunks = [];

      if (durationMs < VAD_MIN_SPEECH_MS) {
        return;
      }

      sendJson(clientWs, { type: 'status', status: 'Verstehe Sprache...' });
      whisper
        .transcribe(combined)
        .then((transcript) => {
          if (closed || !transcript) {
            if (!closed) {
              sendJson(clientWs, { type: 'status', status: 'Listening...' });
            }
            return;
          }
          sendJson(clientWs, { type: 'inputTranscript', text: transcript });
          runAssistantTurn(transcript);
        })
        .catch((err) => {
          console.error('Whisper transcription error:', err);
          if (!closed) {
            sendJson(clientWs, {
              type: 'error',
              message:
                err instanceof Error ? err.message : 'Whisper-Fehler.',
            });
          }
        });
    };

    sendJson(clientWs, { type: 'status', status: 'Session Active' });
    whisper.ensureStarted().catch((err) => {
      console.error('Whisper prewarm error:', err);
      if (!closed) {
        sendJson(clientWs, {
          type: 'error',
          message: err instanceof Error ? err.message : 'Whisper-Startfehler.',
        });
      }
    });

    clientWs.on('close', () => {
      closed = true;
      clearVadTimer();
      activeAbort?.abort();
    });

    clientWs.on('error', (err) => {
      console.error('Client WebSocket error:', err);
      closed = true;
      clearVadTimer();
      activeAbort?.abort();
    });

    clientWs.on('message', (rawData) => {
      if (closed) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawData.toString());
      } catch {
        return;
      }

      if (typeof parsed !== 'object' || parsed === null) return;
      const msg = parsed as { type?: unknown; data?: unknown; text?: unknown };

      if (msg.type === 'text' && typeof msg.text === 'string') {
        const trimmedText = msg.text.trim();
        if (!trimmedText || trimmedText.length > 4000) return;
        sendJson(clientWs, { type: 'interrupted' });
        runAssistantTurn(trimmedText);
        return;
      }

      if (msg.type === 'audio' && typeof msg.data === 'string') {
        if (!msg.data || msg.data.length > 262144) return;
        const pcmChunk = Buffer.from(msg.data, 'base64');
        const rms = computeRmsInt16(pcmChunk);
        const now = Date.now();

        if (rms >= VAD_RMS_THRESHOLD) {
          if (!isSpeaking) {
            isSpeaking = true;
            speechStartedAt = now;
            speechChunks = [];
            sendJson(clientWs, { type: 'interrupted' });
            activeAbort?.abort();
          }
          lastSpeechAt = now;
          speechChunks.push(pcmChunk);

          if (now - speechStartedAt >= VAD_MAX_UTTERANCE_MS) {
            flushSpeechBuffer();
            return;
          }

          clearVadTimer();
          vadTimer = setTimeout(flushSpeechBuffer, VAD_SILENCE_MS);
        } else if (isSpeaking) {
          speechChunks.push(pcmChunk);
          if (now - lastSpeechAt >= VAD_SILENCE_MS) {
            flushSpeechBuffer();
          }
        }
      }
    });
  });

  if (process.env.NODE_ENV === 'development') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = options.distDir ?? path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((req, res, next) => {
      if (
        req.method === 'GET' &&
        !req.path.startsWith('/api') &&
        !req.path.startsWith('/ws')
      ) {
        res.sendFile(path.join(distDir, 'index.html'));
        return;
      }
      next();
    });
  }

  const port = options.port ?? (Number(process.env.PORT) || 3000);
  const host = options.host ?? '0.0.0.0';

  await new Promise<void>((resolve) => {
    server.listen(port, host, () => {
      resolve();
    });
  });

  const address = server.address();
  const actualPort =
    typeof address === 'object' && address ? address.port : port;
  console.log(`Server listening on http://${host}:${actualPort}`);

  return {
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        whisper.stop();
        wss.close();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const isEntryPoint =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntryPoint) {
  startServer().catch((err) => {
    console.error('Fatal server startup error:', err);
    process.exit(1);
  });
}
