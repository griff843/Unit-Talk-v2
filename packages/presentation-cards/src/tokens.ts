export const COLORS = {
  black: '#0A0A0B',
  panel: '#151618',
  graphite: '#24262A',
  rule: '#33363B',
  mute: '#8C9096',
  white: '#FFFFFF',
  gold: '#C7A34B',
  win: '#4FA36C',
  loss: '#C0564F',
  push: '#8C9096',
  void: '#6B7380',
  correction: '#9C86C9',
} as const;
export const TEAM_COLORS: Readonly<Record<string, string>> = {
  bos: '#007A33',
  det: '#C8102E',
  uga: '#BA0C2F',
  txst: '#501214',
  lar: '#003594',
  mia: '#F47321',
  utah: '#6CACE4',
};
