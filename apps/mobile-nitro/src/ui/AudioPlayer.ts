import { AudioPlayer, type AudioPlayerStatus } from "app-kcodeuikit";

export type { AudioPlayerStatus };

export function createAudioPlayer(): AudioPlayer {
  return new AudioPlayer();
}
