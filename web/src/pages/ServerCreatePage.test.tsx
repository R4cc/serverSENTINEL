import { serverRuntimeDefinitions } from "@serversentinel/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { RuntimeWizardStep } from "./ServerCreatePage";

function renderPaperRuntime(input: { runtimeVersion?: string; noStableBuild?: boolean; loading?: boolean; minecraftLoading?: boolean } = {}) {
  const runtimeVersion = input.runtimeVersion ?? "132";
  return renderToStaticMarkup(
    <RuntimeWizardStep
      runtimeType="paper"
      runtimeDefinition={serverRuntimeDefinitions.paper}
      minecraftVersion={input.noStableBuild ? "26.2" : "1.21.11"}
      minecraftOptions={[{
        version: input.noStableBuild ? "26.2" : "1.21.11",
        stable: true,
        type: "release",
        recommended: !input.noStableBuild
      }]}
      runtimeVersion={input.noStableBuild ? "" : runtimeVersion}
      runtimeOptions={input.noStableBuild ? [] : [{ id: runtimeVersion, runtimeVersion, stable: true, recommended: true }]}
      recommendedRuntimeVersion={input.noStableBuild ? "" : runtimeVersion}
      minecraftVersionsLoading={input.minecraftLoading}
      runtimeVersionsLoading={input.loading}
      showSnapshots={false}
      javaVersion={input.noStableBuild ? 25 : 21}
      runtimeCompatible={!input.noStableBuild}
      onRuntimeTypeChange={vi.fn()}
      onMinecraftVersionChange={vi.fn()}
      onRuntimeVersionChange={vi.fn()}
      onShowSnapshotsChange={vi.fn()}
    />
  );
}

describe("RuntimeWizardStep", () => {
  it("explains when a Minecraft version has no stable Paper build", () => {
    const html = renderPaperRuntime({ noStableBuild: true });

    expect(html).toContain("No stable Paper build is available for this Minecraft version");
    expect(html).toContain("enable development builds");
  });

  it("shows loading state without flashing the no-stable-build warning", () => {
    const html = renderPaperRuntime({ noStableBuild: true, loading: true });

    expect(html).toContain("Loading compatible Paper builds");
    expect(html).not.toContain("No stable Paper build is available");
  });
});
