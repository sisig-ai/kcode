import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/KCodeWebSocket";

/** Native WebSocket supporting custom HTTP handshake headers (e.g. Authorization: Bearer). */
@iOS({ language: "swift", implementation: { className: "HybridKCodeWebSocket" } })
@Android({ language: "kotlin", implementation: { className: "HybridKCodeWebSocket" } })
export declare class KCodeWebSocket extends HybridObject {
  public constructor(url: string, headers: Record<string, string>);

  send(data: string | ArrayBuffer): Promise<void>;
  close(): void;
  setOnOpened(listener: (() => void) | undefined): void;
  setOnMessage(listener: ((data: string | ArrayBuffer) => void) | undefined): void;
  setOnError(listener: ((message: string) => void) | undefined): void;
  setOnClosed(listener: (() => void) | undefined): void;
}
