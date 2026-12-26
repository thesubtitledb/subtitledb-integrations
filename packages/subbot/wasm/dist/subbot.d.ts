/** The embind surface of wasm/subbot.cpp. Everything answers JSON text. */
export interface SubbotModule {
  /** All of a model's file, or as much of it as comes before its words. */
  load_model(bytes: Uint8Array, flashAttn: boolean): boolean;
  /** Whole tensors of the rest, and words of its table: the first ones left out, or the last. */
  load_more(bytes: Uint8Array): boolean;
  load_words(first: number, count: number, rows: Uint8Array): boolean;
  whole(): boolean;
  load_vad(bytes: Uint8Array): boolean;
  vad(audio: Float32Array): string;
  /**
   * A window, what is to be done with it, and what came of that. With `rests` the one in the
   * middle has to be called through `WebAssembly.promising`: it asks for `rest` every 10 ms,
   * and stops where that says 1.
   */
  bring(audio: Float32Array, optsJson: string, rests: boolean): void;
  _subbot_write(): void;
  /** The encoder's pass alone: true. `_subbot_write` goes on from there with `heard`. */
  _subbot_hear(): void;
  came(): string;
  info(): string;
  free_all(): void;
  set_verbose(v: boolean): void;
  onProgress?: (percent: number) => void;
  onLog?: (text: string) => void;
}

export interface SubbotInit {
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    done: (instance: WebAssembly.Instance) => void,
  ) => void;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
  rest?: () => Promise<number>;
}

export default function createSubbot(init?: SubbotInit): Promise<SubbotModule>;
