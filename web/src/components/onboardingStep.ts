export function onboardingRecommendedStep(input: {
  serverCount: number;
  serverRunning: boolean;
}): 1 | 2 | 3 | 4 {
  if (input.serverCount === 0) return 1;
  return input.serverRunning ? 4 : 3;
}
