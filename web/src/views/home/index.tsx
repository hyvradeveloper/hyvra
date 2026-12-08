import { RobotProvider, RobotView } from "@/components/common/robot-view";
import { shellData } from "@/data/mocks/shell";
import { heroData } from "@/data/mocks/hero";

import { Preloader } from "./intro/preloader";
import { Archive } from "./sections/archive";
import { Footer } from "./sections/footer";
import { Hero } from "./sections/hero";
import { Latest } from "./sections/latest";
import { Stories } from "./sections/stories";
import { Strip } from "./sections/strip";
import { Topics } from "./sections/topics";
import { WarmMedia } from "./warm-media";

/**
 * Home — the whole Gutter page (Concept 24). Blocks in the handoff's order:
 * 01 Hero, 02 Stories, 03 Strip · issue, 04 Topics, 05 Latest,
 * 06 Strip · next issue, 07 Archive, 08 Footer.
 *
 * `robot` is the robot form (obsidian/frontend/robot-form.md): same content at
 * rest, no preloader, no WebGL.
 * ⚠️ Every name, number and photo is a placeholder (handoff → Плейсхолдеры).
 */
export const HomeView = ({ robot = false }: { robot?: boolean }) => {
  return (
    <RobotProvider robot={robot}>
      {robot && <RobotView />}
      {!robot && (
        <Preloader brand={shellData.brand} issueLine={shellData.issueLine} loadingLabel={heroData.preloader.loading} />
      )}
      <main className="hyvra-landing">
        <Hero />
        <Stories />
        <Strip tone="pink" label="Hyvra Neobank" text="Your card · Your choice · Hyvra Neobank · " />
        <Topics />
        <Latest />
        <Strip
          tone="tomato"
          label="Weekly cashback"
          text="Weekly cashback · HYPE · kHYPE · USDC · "
          short="Weekly cashback · HYPE · kHYPE · USDC · "
        />
        <Archive />
      </main>
      <Footer />
      <WarmMedia />
    </RobotProvider>
  );
};
