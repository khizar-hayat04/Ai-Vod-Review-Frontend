export type DrawToolSync = 'pen' | 'arrow' | 'circle' | 'square';
export type FlagCategorySync = 'mistake' | 'good_play' | 'question';

export interface SyncPoint {
  x: number;
  y: number;
}

export type SessionSyncEvent =
  | { type: 'playback'; playing: boolean; currentTime: number }
  | { type: 'seek'; currentTime: number }
  | { type: 'speed'; rate: number }
  | { type: 'zoom'; scale: number; originX: number; originY: number }
  | { type: 'zoom_reset' }
  | {
      type: 'draw';
      tool: DrawToolSync;
      color: string;
      points: SyncPoint[];
    }
  | { type: 'draw_undo' }
  | { type: 'draw_redo' }
  | { type: 'draw_clear' }
  | {
      type: 'note_added';
      id: string;
      timestamp: number;
      category: FlagCategorySync;
      text: string | null;
      kind: 'note' | 'flag';
      /** Past sessions (oldest-first numbers) where a similar mistake was logged. */
      priorSessions?: { sessionNumber: number }[];
    }
  | { type: 'note_deleted'; id: string }
  | { type: 'loop_set'; start: number; end: number }
  | { type: 'loop_clear' }
  | { type: 'asking_question' }
  | { type: 'session_ended' }
  | { type: 'coach_message'; text: string }
  | {
      type: 'explanation_saved';
      id: string;
      video_timestamp: number;
    }
  /** stream_review: which screen feed is the shared main view. */
  | { type: 'feed_select'; feed: 'coach' | 'player' };
