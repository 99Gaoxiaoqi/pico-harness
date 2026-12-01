export interface RendererStyleScanOptions {
  readonly repositoryRoot: string;
}

export const RENDERER_ROOT: string;

export const BASELINE_FILE: string;

export const MAX_PX_FONT_SIZE: number;

export function listRendererCss(repositoryRoot: string): string[];

export function scanStyles(options: RendererStyleScanOptions): {
  readonly colors: Record<string, number>;
  readonly pxFontSizes: Record<string, number>;
  readonly important: readonly {
    readonly file: string;
    readonly line: number;
    readonly justified: boolean;
  }[];
  readonly oversizedFonts: readonly {
    readonly file: string;
    readonly line: number;
    readonly size: number;
  }[];
};

export function scanPrimitiveImports(options: RendererStyleScanOptions): string[];

export function readBaseline(repositoryRoot: string): {
  readonly description?: string;
  readonly colorLiterals: Record<string, number>;
  readonly pxFontSizes: Record<string, number>;
  readonly astryxPrimitiveImports: readonly string[];
};

export function checkRendererStyles(options: RendererStyleScanOptions): {
  readonly failures: string[];
  readonly colors: Record<string, number>;
  readonly pxFontSizes: Record<string, number>;
  readonly important: readonly {
    readonly file: string;
    readonly line: number;
    readonly justified: boolean;
  }[];
  readonly imports: readonly string[];
};

export function buildBaseline(options: RendererStyleScanOptions): {
  readonly description: string;
  readonly colorLiterals: Record<string, number>;
  readonly pxFontSizes: Record<string, number>;
  readonly astryxPrimitiveImports: readonly string[];
};
