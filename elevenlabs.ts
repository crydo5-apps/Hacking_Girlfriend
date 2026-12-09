import { ElevenLabsClient } from '@elevenlabs/elevenlabs-js';

/**
 * Shared ElevenLabs SDK client. Reads `ELEVENLABS_API_KEY` from `process.env`.
 */
export const elevenlabs = new ElevenLabsClient();
