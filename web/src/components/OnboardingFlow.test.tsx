import { describe, expect, it } from "vitest";
import { onboardingRecommendedStep } from "./OnboardingFlow";

describe("onboarding flow", () => {
  it("derives resumable milestones from server state", () => {
    expect(onboardingRecommendedStep({ serverCount: 0, serverRunning: false })).toBe(1);
    expect(onboardingRecommendedStep({ serverCount: 1, serverRunning: false })).toBe(3);
    expect(onboardingRecommendedStep({ serverCount: 1, serverRunning: true })).toBe(4);
  });
});
