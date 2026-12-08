export interface EvalFixture {
  engine: string;
  complexity: 'simple' | 'medium' | 'complex';
}

export const REPLAY_EVAL_FIXTURES: EvalFixture[] = [
  { engine: 'google_ai_overview', complexity: 'simple' },
  { engine: 'google_news', complexity: 'simple' },
  { engine: 'google_jobs', complexity: 'medium' },
  { engine: 'redfin_search', complexity: 'medium' },
  { engine: 'youtube_comments', complexity: 'complex' },
];
