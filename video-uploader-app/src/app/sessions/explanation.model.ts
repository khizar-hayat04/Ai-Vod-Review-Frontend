export type ExplanationDrawTool = 'pen' | 'arrow' | 'circle' | 'square';

export type ExplanationDrawEventPayload =
  | {
      type: 'draw';
      tool: ExplanationDrawTool;
      color: string;
      points: Array<{ x: number; y: number }>;
      relativeTimeMs: number;
    }
  | { type: 'draw_undo'; relativeTimeMs: number }
  | { type: 'draw_redo'; relativeTimeMs: number }
  | { type: 'draw_clear'; relativeTimeMs: number };
